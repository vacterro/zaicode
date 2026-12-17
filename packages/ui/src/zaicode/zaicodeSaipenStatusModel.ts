import { isZaicodeHumanBlocker, type ZaicodeProjectRuntimeVerdict } from "@zcode/shared";
import type { ZaicodeSaipenSnapshot } from "./zaicodeSaipenModel.js";

export const ZAICODE_NOT_REPORTED = "Not reported";

/** True when an extracted result is the unreported sentinel (any locale's text). */
export function zaicodeResultIsNotReported(result: string, fmt?: (id: string, values?: Record<string, string | number>) => string): boolean {
  return result === ZAICODE_NOT_REPORTED || (fmt ? result === fmt("zaicode.saipenStatus.notReported") : false);
}

export function extractZaicodeSaipenResult(
  snapshot: ZaicodeSaipenSnapshot | null,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  if (!snapshot) return fmt ? fmt("zaicode.saipenStatus.notReported") : ZAICODE_NOT_REPORTED;
  const lastAction = snapshot.lastAction ?? "";
  const matchResult = /^RESULT:\s*(.+)$/im.exec(lastAction);
  if (matchResult?.[1]) return matchResult[1].trim();
  const matchVerify = /verify\s*->\s*(PASS|FAIL)(?:\s*\[target:\s*([^\]]+)\])?/i.exec(lastAction);
  if (matchVerify && matchVerify[1]) {
    const verdict = matchVerify[1].toUpperCase();
    const target = matchVerify[2];
    return `${verdict}${target ? ` (${target})` : ""}`;
  }
  const matchReview = /review\s*->\s*(APPROVED|REJECTED)(?:\s*\[target:\s*([^\]]+)\])?/i.exec(lastAction);
  if (matchReview && matchReview[1]) {
    const verdict = matchReview[1].toUpperCase();
    const target = matchReview[2];
    return `${verdict}${target ? ` (${target})` : ""}`;
  }
  const matchFinish = /ticket finished.*?([A-Z]-\d+)?/i.exec(lastAction);
  if (matchFinish) {
    const ticket = matchFinish[1] ?? "";
    return fmt ? fmt("zaicode.saipenStatusModel.finishedTicket", { ticket }) : `Finished ${ticket}`.trim();
  }
  return fmt ? fmt("zaicode.saipenStatus.notReported") : ZAICODE_NOT_REPORTED;
}

export function extractZaicodeSaipenRefusal(snapshot: ZaicodeSaipenSnapshot | null): string | null {
  if (!snapshot) return null;
  const blocker = snapshot.blocker ?? snapshot.projection?.blocker ?? "";
  if (/^REFUSE(?:_|\s*\[|\b)/i.test(blocker)) return blocker;
  if (snapshot.readError && /^REFUSE/i.test(snapshot.readError)) return snapshot.readError;
  return null;
}

export function isZaicodeNeedUser(snapshot: ZaicodeSaipenSnapshot | null): boolean {
  if (!snapshot) return false;
  const blocker = snapshot.blocker ?? snapshot.projection?.blocker;
  if (isZaicodeHumanBlocker(blocker) || /^\s*(?:WAIT_OPERATOR|WAIT_USER)\b/i.test(blocker ?? "")) return true;
  const phase = (snapshot.phase ?? snapshot.projection?.phase ?? "").toUpperCase();
  if (phase === "WAIT_OPERATOR" || phase === "WAIT_USER") return true;
  return false;
}

export function resolveZaicodeLiveStatus(
  snapshot: ZaicodeSaipenSnapshot | null,
  verdict: ZaicodeProjectRuntimeVerdict | null,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
  blockerSeen = false,
): { status: string; statusId: string; variant: "default" | "running" | "warning" | "danger" | "success" } {
  const known = (en: string, idKey: string, variant: "default" | "running" | "warning" | "danger" | "success") => ({
    status: fmt ? fmt(`zaicode.saipenStatusModel.status.${idKey}`) : en,
    statusId: `zaicode.saipenStatusModel.status.${idKey}`,
    variant,
  });
  if (!snapshot) {
    return known("NO SAIPEN", "NO_SAIPEN", "default");
  }
  if (snapshot.readError) {
    return known("UNAVAILABLE", "UNAVAILABLE", "danger");
  }
  if (snapshot.blocker && blockerSeen) {
    return known("BLOCKED", "BLOCKED", "default");
  }
  if (isZaicodeNeedUser(snapshot)) {
    return known("WAIT_OPERATOR", "WAIT_OPERATOR", "warning");
  }
  if (snapshot.blocker && !isZaicodeHumanBlocker(snapshot.blocker)) {
    return known("BLOCKED", "BLOCKED", "danger");
  }
  if (verdict?.state === "working") {
    return known("RUNNING", "RUNNING", "running");
  }
  const phase = (snapshot.phase ?? snapshot.projection?.phase ?? "").trim().toUpperCase();
  if (phase) {
    if (phase === "DONE") return known("DONE", "DONE", "success");
    return { status: phase, statusId: `zaicode.saipenStatusModel.status.${phase}`, variant: "default" as const };
  }
  if (snapshot.counts.doing > 0) {
    return known("DOING", "DOING", "default");
  }
  if (snapshot.counts.todo === 0 && snapshot.counts.doing === 0) {
    return known("DONE", "DONE", "success");
  }
  return known("IDLE", "IDLE", "default");
}

export function formatFreshness(
  timestamp?: number | string | null,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  if (!timestamp) return fmt ? fmt("zaicode.saipenStatusModel.fresh") : "fresh";
  const ms = typeof timestamp === "string" ? Date.parse(timestamp) : timestamp;
  if (!ms || Number.isNaN(ms)) return fmt ? fmt("zaicode.saipenStatusModel.fresh") : "fresh";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return fmt ? fmt("zaicode.saipenStatusModel.agoSeconds", { seconds: diffSec }) : `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return fmt ? fmt("zaicode.saipenStatusModel.agoMinutes", { minutes: diffMin }) : `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  return fmt ? fmt("zaicode.saipenStatusModel.agoHours", { hours: diffHours }) : `${diffHours}h ago`;
}
