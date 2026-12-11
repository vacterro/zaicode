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
export function sharedLimitWindowLockedText(
  window: Pick<
    ZaicodeSharedLimitsWindow,
    "gatedBy" | "key" | "label" | "available" | "remainingPercent"
  >,
): string {
  return window.gatedBy ? `locked by ${window.gatedBy}` : sharedLimitWindowText(window);
}

/** Typed status in words; a carried reading is STALE even when its numbers stay. */
export function sharedLimitStatusWord(
  account: Pick<ZaicodeSharedLimitsAccount, "status" | "ok" | "carried" | "error">,
): string {
  if (account.carried) return "Stale";
  if (account.ok) return "";
  switch (account.status) {
    case "AUTH_REQUIRED":
      return "Sign-in required";
    case "RATE_LIMITED":
      return "Rate limited";
    case "UNSUPPORTED":
      return "Unsupported";
    case "ERROR":
      return "Error";
    case "STALE":
      return "Stale";
    case "UNAVAILABLE":
      return "Unavailable";
  }
  return account.error === "CONTEXT_OFFLINE" ? "Offline" : "Unavailable";
}

/** The latest refresh failed while the last good reading is still shown. */
export function sharedLimitRefreshNote(
  account: Pick<ZaicodeSharedLimitsAccount, "status" | "ok" | "carried">,
): string {
  if (account.ok && !account.carried) return "";
  if (account.status === "RATE_LIMITED") return "latest refresh: rate limited";
  if (account.status === "AUTH_REQUIRED") return "latest refresh: sign-in required";
  if (account.status === "UNSUPPORTED") return "latest refresh: unsupported";
  if (account.status === "ERROR") return "latest refresh failed";
  return "";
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
): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const window of account.windows) {
    const identity = window.group ? `${window.group}/${window.key}` : window.key;
    if (seen.has(identity)) continue;
    seen.add(identity);
    parts.push(`${sharedLimitWindowLabel(window)} ${window.available ? sharedLimitWindowText(window) : "N/A"}`);
  }
  const status = sharedLimitStatusWord(account);
  const name = account.plan ? `${account.name} (${account.plan})` : account.name;
  return [name, ...parts, ...(status ? [status] : [])].join(" · ");
}

/** How old the producer's document is, in the indicator's own words. */
export function formatSharedLimitFreshness(checkedAtEpoch: number | null, now: number): string {
  if (!checkedAtEpoch || !Number.isFinite(checkedAtEpoch) || checkedAtEpoch <= 0) return "update time unknown";
  const age = now - checkedAtEpoch;
  if (age < 90) return "updated just now";
  if (age < 3600) return `updated ${Math.floor(age / 60)}m ago`;
  if (age < 86400) return `updated ${Math.floor(age / 3600)}h ago`;
  return `updated ${Math.floor(age / 86400)}d ago`;
}

/** Exact reset countdown, never `0m` for a past or missing reset. */
export function formatSharedLimitReset(resetEpoch: number | null, now: number): string {
  if (!resetEpoch || !Number.isFinite(resetEpoch) || resetEpoch <= 0) return "";
  const left = resetEpoch - now;
  if (left < 0) return "reset due";
  if (left < 60) return "resets <1m";
  if (left < 3600) return `resets ${Math.round(left / 60)}m`;
  if (left < 86400) return `resets ${Math.round(left / 3600)}h`;
  return `resets ${Math.round(left / 86400)}d`;
}

export interface SharedLimitDetailRow {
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
    { label: "Plan", value: account.plan || "not stated" },
    {
      label: "Identity",
      value: account.verifiedIdentity ? "verified by provider" : "not verified",
    },
    { label: "Freshness", value: freshness },
  ];
  for (const window of account.windows) {
    rows.push({
      label: sharedLimitWindowLabel(window),
      value: percentAllowed(window)
        ? `${sharedLimitWindowText(window)} left${formatSharedLimitReset(window.resetEpoch, now) ? ` · ${formatSharedLimitReset(window.resetEpoch, now)}` : ""}`
        : window.gatedBy
          ? `N/A · ${sharedLimitWindowLockedText(window)}`
          : sharedLimitWindowLockedText(window),
    });
  }
  const status = sharedLimitStatusWord(account);
  if (status) rows.push({ label: "Status", value: status });
  const refresh = sharedLimitRefreshNote(account);
  if (refresh) rows.push({ label: "Refresh", value: refresh });
  if (account.carriedNote) rows.push({ label: "Last good", value: account.carriedNote });
  if (account.error) rows.push({ label: "Detail", value: account.error });
  return rows;
}

/** Short badge for the indicator row; identity stays the provider's, not the name's. */
export function sharedLimitBadge(providerId: string): string {
  if (providerId === "commandcode") return "CC";
  if (providerId === "opencode-go") return "OC";
  return providerId.slice(0, 2).toUpperCase();
}
