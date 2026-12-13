import { useEffect, useState } from "react";
import { RotateCw, Square } from "lucide-react";
import { toast } from "@/components/ui/toast.js";
import { useZaicodeRetryLedger } from "./zaicodeRetryPolicy.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { useZaicodeSessionBriefs } from "./zaicodeContinue.js";
import { getZaicodeRecoveryStatus } from "./zaicodeBackgroundSupervisor.js";
import { useZaicodeSecondNow } from "./zaicodeSecondClock.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * SRC-082 & T-505: an automatic retry or recovery that nobody can see is a hole.
 * While any session has a retry or provider recovery scheduled, this row says how many,
 * when the next one goes out, and stops them all with one click (and keeps them stopped
 * until the same button turns them back on).
 * Nothing is drawn when nothing is scheduled/recovering and nothing is halted.
 */
export function ZaicodeRetryLedgerChip() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const pending = useZaicodeRetryLedger((state) => state.pending);
  const halted = useZaicodeRetryLedger((state) => state.halted);
  const briefs = useZaicodeSessionBriefs((state) => state.sessions);
  // SRC-610:R001: the shared clock, subscribed only while something counts down.
  const [live, setLive] = useState(false);
  const now = useZaicodeSecondNow(live);

  const entries = Object.values(pending).sort((left, right) => left.nextAt - right.nextAt);
  const recovering = briefs
    .map((brief) => ({ brief, recovery: getZaicodeRecoveryStatus(brief, { now }) }))
    .filter(({ recovery }) =>
      recovery.status === "WAITING_PROVIDER" ||
      recovery.status === "WAITING_QUOTA_RESET" ||
      recovery.status === "WAITING_AUTHORIZATION" ||
      recovery.status === "SWITCHING_ROUTE" ||
      recovery.status === "RECOVERING",
    );

  const active = entries.length > 0 || recovering.length > 0;
  useEffect(() => {
    setLive(active);
  }, [active]);
  if (!active && !halted) return null;

  const stopAll = () => {
    // Persisted: the setting goes off too, so a restart does not bring the knocking back.
    useZaicodeUiPrefs.getState().update({ autoRetry: false });
    useZaicodeRetryLedger.getState().halt();
    toast(fmt("zaicode.retryLedger.haltedTitle"), { durationMs: 6000 });
  };
  const resume = () => {
    useZaicodeUiPrefs.getState().update({ autoRetry: true });
    useZaicodeRetryLedger.getState().resume();
  };

  const nextEntry = entries[0];
  const earliestProbe = recovering
    .map(({ recovery }) => recovery.nextProbeTime ?? recovery.nextAttemptTime)
    .filter((time): time is number => typeof time === "number" && time > now)
    .sort((a, b) => a - b)[0];

  const nextTimestamp = nextEntry && earliestProbe
    ? Math.min(nextEntry.nextAt, earliestProbe)
    : nextEntry
      ? nextEntry.nextAt
      : earliestProbe ?? 0;

  const seconds = nextTimestamp > 0 ? Math.max(0, Math.ceil((nextTimestamp - now) / 1000)) : 0;
  const totalCount = entries.length + recovering.length;

  const title = halted
    ? fmt("zaicode.retryLedger.stoppedTitle")
    : [
        fmt("zaicode.retryLedger.scheduledHeading"),
        ...entries.map((entry) => fmt("zaicode.retryLedger.entryLine", { title: entry.title, attempt: entry.attempt, seconds: Math.max(0, Math.ceil((entry.nextAt - now) / 1000)), source: entry.source })),
        ...recovering.map(({ brief, recovery }) => fmt("zaicode.retryLedger.recoveryLine", { title: brief.title, status: recovery.why ? fmt(recovery.why.id, recovery.why.values) : fmt("zaicode.recovery.badge.resuming"), route: recovery.selectedRoute ?? recovery.lastFailedRoute ?? fmt("zaicode.retryLedger.currentRoute"), seconds: recovery.nextProbeTime ? Math.max(0, Math.ceil((recovery.nextProbeTime - now) / 1000)) : 0 })),
      ].join("\n");

  // Calm operator pass: a quiet one-line status, not a full-width button
  // strip. The text is the status; the only action folded beside it is
  // stop-all / allow-again, which keeps its exact previous handlers.
  return (
    <div
      className="flex min-w-0 items-center gap-1.5 px-2 pb-1.5 text-ui-xs text-foreground-subtlest"
      data-zaicode-retry-ledger={halted ? "halted" : totalCount}
    >
      {halted ? (
        <Square className="size-3 shrink-0 text-foreground-subtle" aria-hidden="true" />
      ) : (
        <RotateCw className="size-3 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 truncate" title={title}>
        {halted
          ? fmt("zaicode.retryLedger.stoppedWord")
          : fmt("zaicode.retryLedger.summaryTitle", { total: totalCount, seconds })}
      </span>
      <button
        type="button"
        className="shrink-0 border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover hover:text-foreground"
        title={title}
        aria-label={fmt(halted ? "zaicode.retryLedger.allowTitle" : "zaicode.retryLedger.stopTitle")}
        onClick={halted ? resume : stopAll}
      >
        {halted ? fmt("zaicode.retryLedger.allowWord") : fmt("zaicode.retryLedger.stopAllWord")}
      </button>
    </div>
  );
}
