import { useEffect, useRef } from "react";
import {
  effectiveZaicodeWindows,
  zaicodeBottleneck,
  zaicodeMeasuredGroupAvailability,
  type ZaicodeEngineAvailability,
  type ZaicodeLimitSnapshot,
} from "@zcode/shared";
import {
  readZaicodeEngine,
  readZaicodeEnginesState,
  useZaicodeEngines,
  visibleZaicodeAccounts,
} from "./zaicodeEngines.js";
import { useZaicodeClock } from "./ZaicodeLimitViews.js";
import { detectZaicodeWindowRefills, type ZaicodeRefillMemory } from "./zaicodeLimitRefills.js";
import { decideZaicodeLimitAlert, zaicodeRefillRouteAvailability } from "./zaicodeQuotaRecovery.js";
import { notifyZaicode } from "./zaicodeNotifications.js";
import { endZaicodeGlowsInUse } from "./zaicodeGlow.js";
import { playZaicodeSound } from "./zaicodeSoundBus.js";
import { zaicodeActiveText } from "../i18n/activeText.js";

/**
 * T-278: the meter's refill / low-quota watcher, extracted from
 * ZaicodeLimitMeter so the meter module keeps to the 400-line budget. Mounted
 * once by App; every owner it touches is imported, none is re-owned here.
 */

// ---------------------------------------------------------------------------
// Refill / low alerts (once per window per reset cycle, like LIMISAW)
// ---------------------------------------------------------------------------

/**
 * Watches every engine: a window that really reset (its quota climbed back
 * near full) is announced by name ("C2 weekly reset") and glows on the meter
 * and the sidebar tile for the scenario's minutes; a drop under 20% or out of
 * quota is announced once per reset cycle. Mount once.
 */
export function useZaicodeLimitAlerts(): void {
  const seenRef = useRef<Map<string, ZaicodeEngineAvailability>>(new Map());
  const alertedLowRef = useRef<Set<string>>(new Set());
  const refillMemoryRef = useRef<Map<string, ZaicodeRefillMemory>>(new Map());
  const engines = useZaicodeEngines();
  const now = useZaicodeClock(60_000);

  useEffect(() => {
    const state = readZaicodeEnginesState();
    // Quota levels now, for the "glow ends when the quota is used" rule.
    const remainingByKey = new Map<string, number>();
    for (const account of visibleZaicodeAccounts(state)) {
      const snapshot = state.limits[account.id];
      if (!snapshot || snapshot.windows.length === 0) continue;
      // Operator 2026-12-19: a passed reset time is a clock guess, not a reset.
      // effectiveZaicodeWindows rewrites it to 100 (assumedFull) and zeroes a
      // gated shorter window; alerting from those rewrites announced "reset" /
      // "quota is back" although the vendor reported no change. Alerts read
      // vendor-measured numbers only; the panel keeps its effective display.
      const reading = readZaicodeEngine(account, snapshot, now, { measured: true });
      if (reading.remaining === null) continue;
      remainingByKey.set(`engine:${account.id}`, reading.remaining);
      // Glow lifetime follows the panel's effective numbers (a gated window
      // reads 0, so its glow ends when its pool is blocked again).
      for (const window of effectiveZaicodeWindows(snapshot.windows, now)) {
        if (window.remainingPercent !== null)
          remainingByKey.set(`window:${account.id}|${window.key}`, window.remainingPercent);
      }
      // Raw vendor readings: gating and assumedFull are inferences, not usage
      // changes, so they can never count as a climb ("reset").
      const measuredWindows = snapshot.windows.map((window) => ({
        key: window.key,
        label: window.label,
        remainingPercent: window.assumedFull || window.gatedBy ? null : window.remainingPercent,
        group: window.group,
      }));
      const refills = detectZaicodeWindowRefills(account.id, measuredWindows, refillMemoryRef.current);
      const low = reading.availability === "low";
      const previous = seenRef.current.get(account.id);
      seenRef.current.set(account.id, reading.availability);
      // T-484 (SRC-346): one effective-route decision for every success channel.
      // A window refill is a meter fact; the recovery is a route transition --
      // a 5h climb under a spent weekly stays blocked, so no toast, Windows
      // notification, sound or glow fires. The meter keeps the number.
      const decision = decideZaicodeLimitAlert({
        previous: previous ?? null,
        current: reading.availability,
        refilled: refills.length > 0,
        confirmed: !reading.stale,
        // T-486 (SRC-347): the route the climbed windows belong to. A refill in
        // a pool whose own weekly is still spent must not borrow another pool's
        // availability to announce "Fresh quota". Measured: a weekly whose
        // reset time merely passed is not full (operator 2026-12-19).
        refilledRoute: zaicodeRefillRouteAvailability(refills, (group) =>
          zaicodeMeasuredGroupAvailability(snapshot, group),
        ),
      });
      if (decision.kind === "refill") {
        const names = refills.map((refill) => refill.label).join(" + ");
        playZaicodeSound("limits.refill");
        notifyZaicode("limits.refill", {
          header: zaicodeActiveText("zaicode.limitAlerts.limits"),
          title: zaicodeActiveText("zaicode.limitAlerts.reset", { engine: account.short, names }),
          body: `${account.label}: ${refills
            .map(
              (refill) => `${refill.label} ${Math.round(refill.from)}% → ${Math.round(refill.to)}%`,
            )
            .join(", ")}`,
          status: zaicodeActiveText("zaicode.limitAlerts.freshQuota"),
          key: `refill:${account.id}`,
          highlight: [
            `engine:${account.id}`,
            ...refills.map((refill) => `window:${account.id}|${refill.key}`),
          ],
          highlightLabel: zaicodeActiveText("zaicode.limitAlerts.reset2", { names }),
          highlightPeaks: {
            [`engine:${account.id}`]: reading.remaining,
            ...Object.fromEntries(
              refills.map((refill) => [`window:${account.id}|${refill.key}`, refill.to]),
            ),
          },
        });
        continue;
      }
      if (decision.kind === "suppressed-refill") continue;
      // The first observation only records what is already true.
      if (!previous) {
        if (low || reading.availability === "blocked")
          alertedLowRef.current.add(lowKey(account.id, snapshot, now));
        continue;
      }
      if (decision.kind === "recovered") {
        playZaicodeSound("limits.refill");
        notifyZaicode("limits.refill", {
          header: zaicodeActiveText("zaicode.limitAlerts.limits"),
          title: zaicodeActiveText("zaicode.limitAlerts.hasQuotaAgain", { engine: account.short }),
          body: zaicodeActiveText("zaicode.limitAlerts.left", { label: account.label, percent: Math.round(reading.remaining) }),
          status: zaicodeActiveText("zaicode.limitAlerts.backToWork"),
          key: `refill:${account.id}`,
          highlight: [`engine:${account.id}`],
          highlightLabel: zaicodeActiveText("zaicode.limitAlerts.quotaBack"),
          highlightPeaks: { [`engine:${account.id}`]: reading.remaining },
        });
      } else if (decision.kind === "warn") {
        const blocked = reading.availability === "blocked";
        const key = lowKey(account.id, snapshot, now);
        if (!alertedLowRef.current.has(key)) {
          alertedLowRef.current.add(key);
          playZaicodeSound("limits.low");
          notifyZaicode("limits.low", {
            header: zaicodeActiveText("zaicode.limitAlerts.limits"),
            title: `${account.short} ${blocked ? zaicodeActiveText("zaicode.limitAlerts.isOutOfQuota") : zaicodeActiveText("zaicode.limitAlerts.isLow", { percent: Math.round(reading.remaining) })}`,
            body: `${account.label}${reading.bottleneckLabel ? ` · ${reading.bottleneckLabel}` : ""}`,
            status: blocked ? zaicodeActiveText("zaicode.limitAlerts.outOfQuota") : zaicodeActiveText("zaicode.limitAlerts.lowQuota"),
            key: `low:${account.id}`,
            highlight: [`engine:${account.id}`],
            highlightLabel: blocked ? zaicodeActiveText("zaicode.limitAlerts.outOfQuota2") : zaicodeActiveText("zaicode.limitAlerts.low"),
          });
        }
      }
    }
    endZaicodeGlowsInUse(remainingByKey);
  }, [engines, now]);
}

function lowKey(accountId: string, snapshot: ZaicodeLimitSnapshot, now: number): string {
  const bottleneck = zaicodeBottleneck(snapshot.windows, now);
  return `${accountId}|${bottleneck?.key ?? ""}|${bottleneck?.resetsAt ?? ""}`;
}
