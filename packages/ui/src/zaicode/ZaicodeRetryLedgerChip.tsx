import { useEffect, useState } from "react";
import { RotateCw, Square } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useZaicodeRetryLedger } from "./zaicodeRetryPolicy.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { useZaicodeSessionBriefs } from "./zaicodeContinue.js";
import { getZaicodeRecoveryStatus } from "./zaicodeBackgroundSupervisor.js";

/**
 * SRC-082 & T-505: an automatic retry or recovery that nobody can see is a hole.
 * While any session has a retry or provider recovery scheduled, this row says how many,
 * when the next one goes out, and stops them all with one click (and keeps them stopped
 * until the same button turns them back on).
 * Nothing is drawn when nothing is scheduled/recovering and nothing is halted.
 */
export function ZaicodeRetryLedgerChip() {
  const pending = useZaicodeRetryLedger((state) => state.pending);
  const halted = useZaicodeRetryLedger((state) => state.halted);
  const briefs = useZaicodeSessionBriefs((state) => state.sessions);
  const [now, setNow] = useState(() => Date.now());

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
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  if (!active && !halted) return null;

  const stopAll = () => {
    // Persisted: the setting goes off too, so a restart does not bring the knocking back.
    useZaicodeUiPrefs.getState().update({ autoRetry: false });
    useZaicodeRetryLedger.getState().halt();
    toast("Automatic retries stopped for every session. Turn them back on here or in Settings > Workers.", { durationMs: 6000 });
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
    ? "Automatic retries are stopped. Click to allow them again (they still need the sidebar Auto ON)."
    : [
        "Scheduled retries & active recoveries (click: stop them all):",
        ...entries.map((entry) => `${entry.title} · attempt ${entry.attempt} in ${Math.max(0, Math.ceil((entry.nextAt - now) / 1000))} s (${entry.source})`),
        ...recovering.map(({ brief, recovery }) => `${brief.title} · ${recovery.status} (${recovery.selectedRoute ?? recovery.lastFailedRoute ?? "current"}) in ${recovery.nextProbeTime ? Math.max(0, Math.ceil((recovery.nextProbeTime - now) / 1000)) : 0} s`),
      ].join("\n");

  return (
    <div className="px-2 pb-1.5" data-zaicode-retry-ledger={halted ? "halted" : totalCount}>
      <button
        type="button"
        className={cn(
          "flex h-6 w-full min-w-0 items-center justify-center gap-1.5 border px-2 text-ui-xs",
          halted ? "border-border text-foreground-subtle hover:bg-hover" : "border-[var(--color-warning)] text-[var(--color-warning)] hover:bg-hover",
        )}
        title={title}
        onClick={halted ? resume : stopAll}
      >
        {halted ? <Square className="size-3 shrink-0" /> : <RotateCw className="size-3 shrink-0" />}
        <span className="truncate">
          {halted
            ? "AUTO-RETRY STOPPED · click to allow"
            : `RETRY / RECOVERY ${totalCount} · next ${seconds} s · click to stop all`}
        </span>
      </button>
    </div>
  );
}
