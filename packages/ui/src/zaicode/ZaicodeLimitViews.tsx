import { useEffect, useState } from "react";
import {
  ZAICODE_ENGINE_VENDOR_LABELS,
  effectiveZaicodeWindows,
  formatZaicodeDuration,
  formatZaicodeWindowReset,
  zaicodeNextRefillAt,
  zaicodeBottleneck,
  zaicodeWindowStartPhase,
  windowStartFor,
  type ZaicodeEngineAccount,
  type ZaicodeLimitSnapshot,
  type ZaicodeWindowStartPhase,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import {
  ZAICODE_TONE_COLORS,
  readZaicodeEngine,
  readZaicodeEnginesState,
  zaicodeRemainingColor,
  zaicodeRemainingTextColor,
  type ZaicodeEngineReading,
} from "./zaicodeEngines.js";
import { readZaicodeFresh, useZaicodeFreshVersion, useZaicodeNotifySettings } from "./zaicodeNotifications.js";
import { zaicodeGlowHandlers, zaicodeGlowStyle } from "./zaicodeGlow.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { zaicodeSchedulerEligible, zaicodeSchedulerEligibilityPatch } from "./zaicodeSchedulerEligibility.js";
import { ZaicodeResetCreditButton, expiryLabel } from "./ZaicodeResetCreditsSection.js";
import { zaicodeResetCreditRows } from "./zaicodeResetCredits.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * The short and long windows for one quota group, with 5h above weekly.
 *
 * T-471: the meter and the panel below must not disagree about the same window.
 * `gatedBy` is inherited from another window and `assumedFull` is inferred from a
 * reset that has passed — neither is a number the vendor stated, so the panel
 * prints "--" for both. Drawing the raw percentage here instead painted a weekly
 * window reported at 0% as a full meter the moment its reset time passed, which is
 * exactly the "meter says 100% while the weekly is gone" the operator reported.
 * A vendor-reported 0 still renders as 0; only inferences become unknown.
 */
export function zaicodeStackedLimitPair(snapshot: ZaicodeLimitSnapshot | undefined, now: number): [number | null, number | null] {
  if (!snapshot) return [null, null];
  const effective = effectiveZaicodeWindows(snapshot.windows, now).filter((window) => !window.key.startsWith("weekly_"));
  const group = zaicodeBottleneck(snapshot.windows, now)?.group ?? "";
  const measured = (window: typeof effective[number]) =>
    window.gatedBy || window.assumedFull ? null : window.remainingPercent;
  const sorted = effective.filter((window) => window.group === group)
    .sort((left, right) => (left.durationMinutes ?? 0) - (right.durationMinutes ?? 0));
  const short = sorted[0] ? measured(sorted[0]) : null;
  const long = sorted.length > 1 ? sorted[sorted.length - 1] : undefined;
  return [short, long ? measured(long) : short];
}

/** Re-render every `intervalMs` so countdowns and elapsed resets stay true. */
export function useZaicodeClock(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const VENDOR_COLORS: Record<string, string> = {
  claude: "#d9774b",
  codex: "#58a6d8",
  antigravity: "#a78bda",
  zcode: "#d7b54a",
  // Freebuff's own brand accent (FastPrompter measured it from Freebuff's UI assets).
  freebuff: "#50ecb3",
};

export function zaicodeVendorColor(vendor: string): string {
  return VENDOR_COLORS[vendor] ?? "#b8b09a";
}

/** One flat meter, pixel edges, fill = remaining. */
export function ZaicodeLimitBar({
  remaining,
  className,
  stale = false,
}: {
  remaining: number | null;
  className?: string;
  stale?: boolean;
}) {
  const width = remaining === null ? 0 : Math.max(remaining > 0 ? 3 : 0, Math.round(remaining));
  return (
    <span
      className={cn("relative inline-block h-2 overflow-hidden border border-black/60 bg-black/35", className)}
      aria-hidden="true"
    >
      <span
        className="absolute inset-y-0 left-0"
        style={{ width: `${width}%`, background: zaicodeRemainingColor(remaining), opacity: stale ? 0.55 : 1 }}
      />
    </span>
  );
}

export function describeZaicodeReading(
  account: ZaicodeEngineAccount,
  reading: ZaicodeEngineReading,
  snapshot: ZaicodeLimitSnapshot | undefined,
  now: number,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  if (account.optional) return fmt ? fmt("zaicode.limitViews.readingOptional", { label: account.label }) : `${account.label}: optional, sign in any time`;
  if (account.status === "cli-missing") return fmt ? fmt("zaicode.limitViews.readingCliMissing", { label: account.label }) : `${account.label}: CLI missing`;
  if (account.status === "login-required") return fmt ? fmt("zaicode.limitViews.readingSignIn", { label: account.label }) : `${account.label}: sign-in required`;
  if (reading.availability === "blocked") {
    const back = zaicodeNextRefillAt(snapshot, now);
    return back
      ? (fmt ? fmt("zaicode.limitViews.readingBlockedBack", { label: account.label, duration: formatZaicodeDuration(back - now) }) : `${account.label}: blocked · back in ${formatZaicodeDuration(back - now)}`)
      : (fmt ? fmt("zaicode.limitViews.readingBlocked", { label: account.label }) : `${account.label}: blocked`);
  }
  if (reading.remaining === null) return fmt ? fmt("zaicode.limitViews.readingNoReading", { label: account.label }) : `${account.label}: no reading yet`;
  return `${account.label}: ${Math.round(reading.remaining)}% ${reading.bottleneckLabel ?? ""}`.trim();
}

/** Account section: vendor-colored title, then one row per window. */
/**
 * REQ-004: display order only (quota arithmetic untouched). Antigravity's 5h
 * window reads first, weekly next, everything else keeps source order.
 */
export function orderZaicodeLimitWindows<T extends { key: string }>(windows: readonly T[]): T[] {
  const rank = (key: string) => (key === "five_hour" ? 0 : key === "weekly" || key.startsWith("weekly_") ? 1 : 2);
  return windows
    .map((window, index) => ({ window, index }))
    .sort((left, right) => rank(left.window.key) - rank(right.window.key) || left.index - right.index)
    .map((entry) => entry.window);
}

export function ZaicodeAccountLimits({
  account,
  snapshot,
  now,
  probing = false,
  compact = false,
  hideEmptyRows = false,
}: {
  account: ZaicodeEngineAccount;
  snapshot: ZaicodeLimitSnapshot | undefined;
  now: number;
  probing?: boolean;
  compact?: boolean;
  /**
   * T-464: when a meter filter is already narrowing the accounts, a window row
   * that shows 0% adds nothing the filter has not already said. The row is
   * dropped rather than printed as a dead line -- but never at the cost of
   * leaving the account with no row at all, so the last one always survives.
   */
  hideEmptyRows?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  useZaicodeFreshVersion();
  const glow = useZaicodeNotifySettings().glow;
  // SRC-132: Ctrl+Click answers "may the Scheduler route work here?" -- never "is
  // this account usable?". The quota rows below stay exactly as they are.
  const answers = useZaicodeUiPrefs((state) => state.schedulerIneligible);
  const eligible = zaicodeSchedulerEligible({ schedulerIneligible: answers }, account.id);
  const allWindows = snapshot ? orderZaicodeLimitWindows(effectiveZaicodeWindows(snapshot.windows, now)) : [];
  // A 0% window says only "spent"; when the filter is on the account already earned
  // its place, so the row is dropped -- unless dropping every row would blank the
  // account, in which case the spent rows stay as the record of why it is here.
  const windows =
    hideEmptyRows && allWindows.length > 0
      ? (() => {
          const kept = allWindows.filter((window) => {
            const remaining = window.gatedBy || window.assumedFull ? null : window.remainingPercent;
            return remaining === null || remaining > 0;
          });
          return kept.length > 0 ? kept : allWindows;
        })()
      : allWindows;
  // The panel only renders from the meter, which subscribes to this store, so the
  // rolling-window setting read here is the same one the main process started with.
  const rollingConfig = readZaicodeEnginesState().config;
  const updated = snapshot?.fetchedAt ? fmt("zaicode.limitViews.agoSuffix", { duration: formatZaicodeDuration(now - snapshot.fetchedAt) }) : null;
  // T-130: a Codex account with reset credits says so here, with the button, right under the windows they would refill.
  const credits = zaicodeResetCreditRows([account], { [account.id]: snapshot }, now)[0] ?? null;
  return (
    <div
      className={cn("flex flex-col", compact ? "gap-0 leading-[1.2]" : "gap-0.5")}
      data-zaicode-account-limits={account.id}
      data-zaicode-scheduler-eligible={eligible ? "yes" : "no"}
      title={
        eligible
          ? fmt("zaicode.limitViews.ctrlClickEligibleTitle")
          : fmt("zaicode.limitViews.ctrlClickIneligibleTitle")
      }
      onClick={(event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        event.stopPropagation();
        const store = useZaicodeUiPrefs.getState();
        store.update(zaicodeSchedulerEligibilityPatch({ schedulerIneligible: answers }, account.id));
      }}
    >
      <div className="flex items-baseline gap-1.5">
        <span className={cn("font-semibold", !eligible && "opacity-50 line-through")} style={{ color: zaicodeVendorColor(account.vendor) }}>
          {account.label}
        </span>
        {snapshot?.plan ? <span className="text-foreground-subtle">({snapshot.plan})</span> : null}
        <span className="text-foreground-subtlest">
          [{probing ? fmt("zaicode.limitViews.readingWord") : updated ? fmt("zaicode.limitViews.updatedAgo", { ago: updated }) : account.short}]
        </span>
        {!eligible ? <span className="text-foreground-subtlest">{fmt("zaicode.limitViews.notScheduled")}</span> : null}
      </div>
      {account.status !== "ready" && account.status !== "no-plan" ? (
        <div className="pl-2 text-[color:var(--zaicode-warn,#c9a227)]">{account.statusDetail}</div>
      ) : null}
      {windows.length === 0 && account.status === "ready" ? (
        <div className="pl-2 text-foreground-subtlest">{snapshot?.error ?? fmt("zaicode.limitViews.notReadYet")}</div>
      ) : null}
      {windows.map((window) => {
        // 另一个窗口的阻塞或时钟推断不是供应商报告的此窗口用量。
        const remaining = window.gatedBy || window.assumedFull ? null : window.remainingPercent;
        const fresh = readZaicodeFresh(`window:${account.id}|${window.key}`);
        const reset = fresh
          ? fresh.label
          : formatZaicodeWindowReset(window, now);
        const startPhase = zaicodeWindowStartPhase({ account, snapshot, window, config: rollingConfig, now });
        const startRecord = windowStartFor(window.key, snapshot?.windowStart, snapshot?.windowStarts);
        // Only ZAICODE's own start lifecycle is shown. A window nobody has asked
        // ZAICODE to start has no record and needs no line here.
        const startLine = startRecord ? describeZaicodeWindowStartPhase(startPhase, startRecord, now, fmt) : null;
        return (
          <div
            key={window.key}
            className={cn("grid items-center pl-2", compact ? "grid-cols-[124px_52px_34px_1fr] gap-x-1.5" : "grid-cols-[120px_80px_40px_1fr] gap-2")}
            // 紧凑额度行彼此相邻，外扩描边会重叠；仅此处将边框画在行内。
            style={fresh ? { ...zaicodeGlowStyle(fresh, now, glow), outlineOffset: "-1px" } : undefined}
            data-zaicode-fresh={fresh ? "true" : undefined}
            title={fresh ? fmt("zaicode.limitViews.markSeenTitle", { label: fresh.label }) : undefined}
            {...zaicodeGlowHandlers([`window:${account.id}|${window.key}`], Boolean(fresh))}
          >
            <span className="truncate text-foreground-subtle">{window.label}</span>
            <ZaicodeLimitBar remaining={remaining} className="w-full" stale={Boolean(snapshot?.error)} />
            <span className="text-right tabular-nums" style={{ color: zaicodeRemainingTextColor(remaining) }}>
              {remaining === null ? "--" : `${Math.round(remaining)}%`}
            </span>
            <span
              className={cn("truncate", window.gatedBy ? "text-[color:#c8502a]" : "text-foreground-subtlest")}
            >
              — {reset}
            </span>
            {startLine ? (
              <span
                className="col-span-full truncate text-foreground-subtlest"
                data-zaicode-window-start-phase={startPhase}
              >
                {startLine}
              </span>
            ) : null}
          </div>
        );
      })}
      {credits ? (
        <div className="flex items-center gap-2 pl-2" data-zaicode-account-reset-credits={account.id}>
          <span className="shrink-0 font-semibold text-[var(--zaicode-highlight,var(--color-warning))]">
            {fmt("zaicode.limitViews.creditsLine", { count: credits.usable })}
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground-subtlest" title={credits.credit?.description ?? undefined}>
            {credits.credit?.title ? `${credits.credit.title} · ` : ""}
            {expiryLabel(credits.nextExpiresAt, now)}
          </span>
          <ZaicodeResetCreditButton row={credits} />
        </div>
      ) : null}
      {snapshot?.error && windows.length > 0 ? (
        <div className="pl-2 text-foreground-subtlest">{fmt("zaicode.limitViews.lastReadFailed", { error: snapshot.error })}</div>
      ) : null}
      {snapshot?.windowStart ? (
        <div className="pl-2 text-foreground-subtlest" title={snapshot.windowStart.detail}>
          {describeZaicodeWindowStart(snapshot.windowStart, now, fmt)}
        </div>
      ) : null}
    </div>
  );
}

/** Request completion is separate from the vendor-backed countdown above it. */
export function describeZaicodeWindowStart(
  record: { at: number; ok: boolean; detail: string },
  now: number,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  const dur = formatZaicodeDuration(Math.max(0, now - record.at));
  const ago = fmt ? fmt("zaicode.limitViews.agoSuffix", { duration: dur }) : `${dur} ago`;
  // CLI 完成只证明请求被接受；是否真的运行由供应商 quota/reset 决定。
  return record.ok
    ? (fmt ? fmt("zaicode.limitViews.windowStartAccepted", { ago }) : `window start request accepted ${ago}`)
    : (fmt ? fmt("zaicode.limitViews.windowStartFailed", { ago, detail: record.detail }) : `window start failed ${ago}: ${record.detail}`);
}

/**
 * T-397: one line for where an automatic start stands. "Request accepted" is not
 * "window running" -- only a later quota read showing the vendor's own reset is.
 */
export function describeZaicodeWindowStartPhase(
  phase: ZaicodeWindowStartPhase,
  record: { at: number; ok: boolean; detail: string } | null,
  now: number,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string | null {
  const ago = record ? ` ${fmt ? fmt("zaicode.limitViews.agoSuffix", { duration: formatZaicodeDuration(Math.max(0, now - record.at)) }) : `${formatZaicodeDuration(Math.max(0, now - record.at))} ago`}` : "";
  const noDetail = fmt ? fmt("zaicode.limitViews.noDetail") : "no detail";
  switch (phase) {
    case "NOT_STARTED":
      return fmt ? fmt("zaicode.limitViews.startNotStarted") : "window not started yet";
    case "START_REQUESTED":
      return fmt ? fmt("zaicode.limitViews.startRequested", { ago }) : `start requested${ago}`;
    case "START_CONFIRMED":
      return record ? (fmt ? fmt("zaicode.limitViews.startConfirmed", { ago }) : `window started${ago}`) : fmt ? fmt("zaicode.limitViews.startRunning") : "window running";
    case "START_UNVERIFIED":
      return fmt ? fmt("zaicode.limitViews.startUnverified", { ago }) : `start request accepted${ago} but no quota read has confirmed it yet`;
    case "START_FAILED":
      return fmt ? fmt("zaicode.limitViews.startFailed", { ago, detail: record?.detail ?? noDetail }) : `start failed${ago}: ${record?.detail ?? "no detail"}`;
    case "COOLDOWN":
      return fmt ? fmt("zaicode.limitViews.startCooldown", { ago }) : `start requested${ago} — not asking again until the window's own cooldown ends`;
    case "UNSUPPORTED":
      return fmt ? fmt("zaicode.limitViews.startUnsupported") : "automatic start unavailable for this account";
  }
}

/** FastPrompter "AI Usage Limits" panel: every visible account, grouped. */
export function ZaicodeLimitsPanel({
  accounts,
  limits,
  probing,
  now,
  footer,
  hideEmptyRows = false,
}: {
  accounts: readonly ZaicodeEngineAccount[];
  limits: Record<string, ZaicodeLimitSnapshot>;
  probing: readonly string[];
  now: number;
  footer?: React.ReactNode;
  /** T-464: drop zero-allowance window rows once the meter filter has already narrowed the list. */
  hideEmptyRows?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    // SRC-161:REQ-007: the panel used to be a fixed 420px column with 8px gaps
    // and default line-height, inside a card whose height ceiling it could not
    // see. It now fills the card (which is itself clamped to the window), uses
    // 4px section gaps and tight leading, and inherits the card's max-height and
    // internal scrolling, so a long account list scrolls instead of towering.
    // SRC-162: tighter still -- the operator asked for the minimum line height and no voids.
    <div className="flex w-full min-w-0 flex-col gap-0.5 text-ui-xs leading-[1.2]" data-zaicode-limits-panel>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-semibold text-foreground">{fmt("zaicode.limitViews.panelTitle")}</span>
        <span className="min-w-0 truncate text-foreground-subtlest">
          {fmt("zaicode.limitViews.panelSubtitle", { count: accounts.length })}
        </span>
      </div>
      {accounts.length === 0 ? (
        <div className="text-foreground-subtle">{fmt("zaicode.limitViews.panelEmpty")}</div>
      ) : null}
      {accounts.map((account) => (
        <div key={account.id} className="border-t border-border/60 pt-0.5">
          <ZaicodeAccountLimits
            account={account}
            snapshot={limits[account.id]}
            now={now}
            probing={probing.includes(account.id)}
            compact
            hideEmptyRows={hideEmptyRows}
          />
        </div>
      ))}
      {footer ? <div className="border-t border-border/60 pt-1 text-foreground-subtlest">{footer}</div> : null}
    </div>
  );
}

export function zaicodeReadingTitle(
  account: ZaicodeEngineAccount,
  snapshot: ZaicodeLimitSnapshot | undefined,
  now: number,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  const reading = readZaicodeEngine(account, snapshot, now);
  const lines = [
    `${account.label} (${ZAICODE_ENGINE_VENDOR_LABELS[account.vendor]}) · ${account.source}`,
    describeZaicodeReading(account, reading, snapshot, now, fmt),
  ];
  for (const window of snapshot ? effectiveZaicodeWindows(snapshot.windows, now) : []) {
    lines.push(
      `  ${window.label}: ${window.remainingPercent === null ? "--" : `${Math.round(window.remainingPercent)}%`} ${
        window.gatedBy
          ? (fmt ? fmt("zaicode.limitViews.readingTitleBlockedBy", { gate: window.gatedBy }) : `(blocked by ${window.gatedBy})`)
          : formatZaicodeWindowReset(window, now)
      }`,
    );
  }
  if (snapshot?.error) lines.push(`  ${fmt ? fmt("zaicode.limitViews.readingTitleLastRead", { error: snapshot.error }) : `last read: ${snapshot.error}`}`);
  if (snapshot?.windowStart) lines.push(`  ${describeZaicodeWindowStart(snapshot.windowStart, now, fmt)}`);
  if (account.status !== "ready" && account.statusDetail) lines.push(account.statusDetail);
  return lines.join("\n");
}

export { ZAICODE_TONE_COLORS };
