import { useEffect } from "react";
import { create } from "zustand";
import {
  ZAICODE_SHARED_LIMITS_PROVIDERS,
  type ZaicodeSharedLimitsAccount,
  type ZaicodeSharedLimitsRead,
  type ZaicodeSharedLimitsWindow,
} from "@zcode/shared";

/**
 * T-371: renderer half of the shared quota view.
 *
 * The desktop main process reads LIMISAW's published document; this module
 * mirrors the answer, formats it, and offers one explicit reload. There is no
 * timer and no vendor call here: LIMISAW owns every poll, ZAICODE only reads
 * what it already measured.
 */

interface SharedLimitsBridge {
  getZaicodeSharedLimits?(): Promise<ZaicodeSharedLimitsRead>;
}

export function getZaicodeSharedLimitsBridge(): SharedLimitsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const value = (window as unknown as { zcode?: SharedLimitsBridge }).zcode;
  return value?.getZaicodeSharedLimits ? value : undefined;
}

export function zaicodeSharedLimitsAvailable(): boolean {
  return Boolean(getZaicodeSharedLimitsBridge());
}

interface SharedLimitsStore {
  result: ZaicodeSharedLimitsRead | null;
  loading: boolean;
  error: string | null;
  load: () => Promise<void>;
}

export const useZaicodeSharedLimits = create<SharedLimitsStore>((set, get) => ({
  result: null,
  loading: false,
  error: null,
  load: async () => {
    const bridge = getZaicodeSharedLimitsBridge();
    if (!bridge || get().loading) return;
    set({ loading: true, error: null });
    try {
      const result = await bridge.getZaicodeSharedLimits!();
      set({ result, loading: false });
    } catch (error) {
      set({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
}));

let requested = false;

/** Mount once: one local read on first render, then only when the operator asks. */
export function useZaicodeSharedLimitsBridge(): void {
  useEffect(() => {
    if (requested || !zaicodeSharedLimitsAvailable()) return;
    requested = true;
    void useZaicodeSharedLimits.getState().load();
  }, []);
}

/** The two vendors the compact indicator covers, in document order. */
export function visibleSharedLimitAccounts(
  result: ZaicodeSharedLimitsRead | null,
): readonly ZaicodeSharedLimitsAccount[] {
  if (!result || result.state !== "ok") return [];
  return result.accounts.filter((account) =>
    (ZAICODE_SHARED_LIMITS_PROVIDERS as readonly string[]).includes(account.providerId),
  );
}

export function sharedLimitWindowLabel(window: Pick<ZaicodeSharedLimitsWindow, "key" | "label">): string {
  if (window.key === "five_hour") return "5h";
  if (window.key === "weekly") return "Week";
  if (window.key === "monthly") return "Month";
  return window.label || window.key;
}

/**
 * One window as words: a real percentage when the producer has a reading,
 * `N/A` when it does not. An unavailable window is never printed as 0%.
 */
export function sharedLimitWindowText(
  window: Pick<ZaicodeSharedLimitsWindow, "available" | "remainingPercent">,
): string {
  if (!window.available || window.remainingPercent === null) return "N/A";
  return `${Math.round(window.remainingPercent)}%`;
}

/** A window the vendor locked behind a longer one says which window locks it. */
export type SharedLimitFmt = (id: string, values?: Record<string, string | number>) => string;

/** Format an id with values, or the raw id when no formatter is supplied. */
export function sharedLimitText(fmt: SharedLimitFmt | undefined, id: string, values?: Record<string, string | number>): string {
  return fmt ? fmt(id, values) : id;
}

export function sharedLimitWindowLockedText(
  window: Pick<
    ZaicodeSharedLimitsWindow,
    "gatedBy" | "key" | "label" | "available" | "remainingPercent"
  >,
  fmt?: SharedLimitFmt,
): string {
  return window.gatedBy ? sharedLimitText(fmt, "zaicode.sharedLimits.lockedBy", { gatedBy: window.gatedBy }) : sharedLimitWindowText(window);
}

/** Typed status as a bundle id ("" when healthy); a carried reading is STALE even when its numbers stay. */
export function sharedLimitStatusWordId(
  account: Pick<ZaicodeSharedLimitsAccount, "status" | "ok" | "carried" | "error">,
): string {
  if (account.carried) return "zaicode.sharedLimits.status.stale";
  if (account.ok) return "";
  switch (account.status) {
    case "AUTH_REQUIRED":
      return "zaicode.sharedLimits.status.signInRequired";
    case "RATE_LIMITED":
      return "zaicode.sharedLimits.status.rateLimited";
    case "UNSUPPORTED":
      return "zaicode.sharedLimits.status.unsupported";
    case "ERROR":
      return "zaicode.sharedLimits.status.error";
    case "STALE":
      return "zaicode.sharedLimits.status.stale";
    case "UNAVAILABLE":
      return "zaicode.sharedLimits.status.unavailable";
  }
  return account.error === "CONTEXT_OFFLINE" ? "zaicode.sharedLimits.status.offline" : "zaicode.sharedLimits.status.unavailable";
}

export function sharedLimitStatusWord(
  account: Pick<ZaicodeSharedLimitsAccount, "status" | "ok" | "carried" | "error">,
  fmt?: SharedLimitFmt,
): string {
  const id = sharedLimitStatusWordId(account);
  return id ? sharedLimitText(fmt, id) : "";
}

/** The latest refresh failed while the last good reading is still shown (bundle id). */
export function sharedLimitRefreshNoteId(
  account: Pick<ZaicodeSharedLimitsAccount, "status" | "ok" | "carried">,
): string {
  if (account.ok && !account.carried) return "";
  if (account.status === "RATE_LIMITED") return "zaicode.sharedLimits.refresh.rateLimited";
  if (account.status === "AUTH_REQUIRED") return "zaicode.sharedLimits.refresh.signInRequired";
  if (account.status === "UNSUPPORTED") return "zaicode.sharedLimits.refresh.unsupported";
  if (account.status === "ERROR") return "zaicode.sharedLimits.refresh.failed";
  return "";
}

export function sharedLimitRefreshNote(
  account: Pick<ZaicodeSharedLimitsAccount, "status" | "ok" | "carried">,
  fmt?: SharedLimitFmt,
): string {
  const id = sharedLimitRefreshNoteId(account);
  return id ? sharedLimitText(fmt, id) : "";
}

function percentAllowed(window: ZaicodeSharedLimitsWindow): boolean {
  return window.available && window.remainingPercent !== null;
}

/** `5h 89% · Week 62% · Month N/A` — the row's second line, without the name. */
export function formatSharedLimitWindowsLine(
  account: Pick<ZaicodeSharedLimitsAccount, "windows">,
): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const window of account.windows) {
    const identity = window.group ? `${window.group}/${window.key}` : window.key;
    if (seen.has(identity)) continue;
    seen.add(identity);
    parts.push(`${sharedLimitWindowLabel(window)} ${sharedLimitWindowText(window)}`);
  }
  return parts.join(" · ");
}

/** `CommandCode (GOAT) · 5h 89% · Week 62% · Month N/A` — unknown is N/A, not 0%. */
export function formatSharedLimitCompactLine(
  account: Pick<ZaicodeSharedLimitsAccount, "name" | "plan" | "windows"> & {
    status: string;
    ok: boolean;
    carried: boolean;
    error: string;
  },
  fmt?: SharedLimitFmt,
): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const window of account.windows) {
    const identity = window.group ? `${window.group}/${window.key}` : window.key;
    if (seen.has(identity)) continue;
    seen.add(identity);
    parts.push(`${sharedLimitWindowLabel(window)} ${window.available ? sharedLimitWindowText(window) : "N/A"}`);
  }
  const status = sharedLimitStatusWord(account, fmt);
  const name = account.plan ? `${account.name} (${account.plan})` : account.name;
  return [name, ...parts, ...(status ? [status] : [])].join(" · ");
}

/** How old the producer's document is, in the indicator's own words (formatted via fmt). */
export function formatSharedLimitFreshness(checkedAtEpoch: number | null, now: number, fmt?: SharedLimitFmt): string {
  if (!checkedAtEpoch || !Number.isFinite(checkedAtEpoch) || checkedAtEpoch <= 0) return sharedLimitText(fmt, "zaicode.sharedLimits.freshnessUnknown");
  const age = now - checkedAtEpoch;
  if (age < 90) return sharedLimitText(fmt, "zaicode.sharedLimits.updatedJustNow");
  if (age < 3600) return sharedLimitText(fmt, "zaicode.sharedLimits.updatedMinutesAgo", { minutes: Math.floor(age / 60) });
  if (age < 86400) return sharedLimitText(fmt, "zaicode.sharedLimits.updatedHoursAgo", { hours: Math.floor(age / 3600) });
  return sharedLimitText(fmt, "zaicode.sharedLimits.updatedDaysAgo", { days: Math.floor(age / 86400) });
}

/** Exact reset countdown, never `0m` for a past or missing reset (formatted via fmt). */
export function formatSharedLimitReset(resetEpoch: number | null, now: number, fmt?: SharedLimitFmt): string {
  if (!resetEpoch || !Number.isFinite(resetEpoch) || resetEpoch <= 0) return "";
  const left = resetEpoch - now;
  if (left < 0) return sharedLimitText(fmt, "zaicode.sharedLimits.resetDue");
  if (left < 60) return sharedLimitText(fmt, "zaicode.sharedLimits.resetsUnder1m");
  if (left < 3600) return sharedLimitText(fmt, "zaicode.sharedLimits.resetsMinutes", { minutes: Math.round(left / 60) });
  if (left < 86400) return sharedLimitText(fmt, "zaicode.sharedLimits.resetsHours", { hours: Math.round(left / 3600) });
  return sharedLimitText(fmt, "zaicode.sharedLimits.resetsDays", { days: Math.round(left / 86400) });
}

export interface SharedLimitDetailRow {
  readonly labelId: string;
  readonly valueId?: string;
  readonly valueValues?: Record<string, string | number>;
  readonly valueText?: string;
  readonly label: string;
  readonly value: string;
}

/** The expanded rows: every measured fact, in the order the operator reads it. */
export function sharedLimitDetailRows(
  account: ZaicodeSharedLimitsAccount,
  now: number,
  freshness: string,
): readonly SharedLimitDetailRow[] {
  const rows: SharedLimitDetailRow[] = [
    { labelId: "zaicode.sharedLimits.detail.plan", valueId: account.plan ? undefined : "zaicode.sharedLimits.notStated", valueText: account.plan || undefined, label: "Plan", value: account.plan || "not stated" },
    {
      labelId: "zaicode.sharedLimits.detail.identity",
      valueId: account.verifiedIdentity ? "zaicode.sharedLimits.verifiedByProvider" : "zaicode.sharedLimits.notVerified",
      label: "Identity",
      value: account.verifiedIdentity ? "verified by provider" : "not verified",
    },
    { labelId: "zaicode.sharedLimits.detail.freshness", valueText: freshness, label: "Freshness", value: freshness },
  ];
  for (const window of account.windows) {
    if (percentAllowed(window)) {
      const text = sharedLimitWindowText(window);
      const reset = formatSharedLimitReset(window.resetEpoch, now);
      rows.push({
        labelId: "zaicode.sharedLimits.detail.window",
        label: sharedLimitWindowLabel(window),
        valueId: reset ? "zaicode.sharedLimits.leftSuffix" : undefined,
        valueValues: reset ? { text: `${text} · ${reset}` } : undefined,
        valueText: reset || text,
        value: reset ? `${text} left · ${reset}` : text,
      });
    } else if (window.gatedBy) {
      rows.push({
        labelId: "zaicode.sharedLimits.detail.window",
        label: sharedLimitWindowLabel(window),
        valueId: "zaicode.sharedLimits.naLine",
        valueValues: { text: `locked by ${window.gatedBy}` },
        value: `N/A · locked by ${window.gatedBy}`,
      });
    } else {
      rows.push({
        labelId: "zaicode.sharedLimits.detail.window",
        label: sharedLimitWindowLabel(window),
        value: sharedLimitWindowLockedText(window),
        valueText: sharedLimitWindowLockedText(window),
      });
    }
  }
  const statusId = sharedLimitStatusWordId(account);
  if (statusId) rows.push({ labelId: "zaicode.sharedLimits.detail.status", valueId: statusId, label: "Status", value: statusId });
  const refreshId = sharedLimitRefreshNoteId(account);
  if (refreshId) rows.push({ labelId: "zaicode.sharedLimits.detail.refresh", valueId: refreshId, label: "Refresh", value: refreshId });
  if (account.carriedNote) rows.push({ labelId: "zaicode.sharedLimits.detail.lastGood", valueText: account.carriedNote, label: "Last good", value: account.carriedNote });
  if (account.error) rows.push({ labelId: "zaicode.sharedLimits.detail.detail", valueText: account.error, label: "Detail", value: account.error });
  return rows;
}

/** Short badge for the indicator row; identity stays the provider's, not the name's. */
export function sharedLimitBadge(providerId: string): string {
  if (providerId === "commandcode") return "CC";
  if (providerId === "opencode-go") return "OC";
  return providerId.slice(0, 2).toUpperCase();
}
