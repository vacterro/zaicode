import { useEffect, useState } from "react";
import { RotateCw, X } from "lucide-react";
import type { ZaicodeAutoRetryState } from "./zaicodeAutoRetry.js";
import { ZaicodeAutoRetryButton } from "./ZaicodeAutoRetryButton.js";
import { getZaicodeRecoveryStatus } from "./zaicodeBackgroundSupervisor.js";
import { useZaicodeSecondNow } from "./zaicodeSecondClock.js";
import { useZaicodeSessionBriefs } from "./zaicodeContinue.js";

/** One line under the error banner: when the next automatic retry happens, and how to stop it. */
export function ZaicodeAutoRetryNotice({ state }: { state: ZaicodeAutoRetryState }) {
  // SRC-610:R001: the shared clock, subscribed only while a retry counts down.
  const [live, setLive] = useState(false);
  const now = useZaicodeSecondNow(live);
  const briefs = useZaicodeSessionBriefs((s) => s.sessions);
  const brief = state.sessionId ? briefs.find((b) => b.sessionId === state.sessionId) : null;
  const recovery = brief ? getZaicodeRecoveryStatus(brief, { now }) : null;
  const recoveryNextAt = recovery?.nextProbeTime ?? recovery?.nextAttemptTime ?? null;
  const recoverySeconds = recoveryNextAt ? Math.max(0, Math.ceil((recoveryNextAt - now) / 1000)) : null;

  // SRC-070 (D): the notice is closable in every state it can be in. Closing
  // it stops the retry behind it, so the source event is not silenced -- the
  // next new error arms it again -- and nothing fires where the operator
  // cannot reach it.
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    setClosed(false);
  }, [state.attempts, state.exhausted, state.armed]);
  const counting = Boolean(state.nextAt || recoveryNextAt);
  useEffect(() => {
    setLive(counting);
  }, [counting]);
  if (closed) return null;
  if (!state.available && !state.exhausted && (!recovery || recovery.status === "DONE")) return null;
  const seconds = state.nextAt ? Math.max(0, Math.ceil((state.nextAt - now) / 1000)) : null;
  const close = () => {
    state.stop();
    setClosed(true);
  };
  return (
    <div
      role="status"
      className="mt-1 flex flex-wrap items-center gap-2 border border-border bg-card px-2 py-1 text-ui-xs text-foreground-subtle"
      data-zaicode-auto-retry={state.nextAt ? "armed" : state.exhausted ? "exhausted" : "idle"}
      data-zaicode-recovery-status={recovery?.status ?? "none"}
      data-zaicode-recovery-route={recovery?.selectedRoute ?? recovery?.lastFailedRoute ?? ""}
      data-zaicode-recovery-next-at={recoveryNextAt ?? ""}
    >
      <RotateCw className={state.nextAt || recoveryNextAt ? "size-3.5 animate-spin [animation-duration:3s]" : "size-3.5"} />
      {recovery?.status === "WAITING_PROVIDER" ? (
        <span data-zaicode-recovery-view="waiting-provider">
          Waiting for provider recovery ({recovery.lastFailedRoute ?? "current"}) · next probe in{" "}
          <strong className="font-normal text-foreground tabular-nums">{recoverySeconds ?? 120} s</strong>
          {recovery.reason ? ` · ${recovery.reason}` : ""}
        </span>
      ) : recovery?.status === "WAITING_AUTHORIZATION" ? (
        <span data-zaicode-recovery-view="waiting-authorization">
          Waiting for authorization · {recovery.reason ?? "Operator authorization required"}
        </span>
      ) : recovery?.status === "SWITCHING_ROUTE" ? (
        <span data-zaicode-recovery-view="switching-route">
          Switching route to <strong className="font-normal text-foreground">{recovery.selectedRoute}</strong>
          {recovery.reason ? ` · ${recovery.reason}` : ""}
        </span>
      ) : recovery?.status === "WAITING_QUOTA_RESET" ? (
        <span data-zaicode-recovery-view="waiting-quota-reset">
          Waiting for quota reset · next probe in{" "}
          <strong className="font-normal text-foreground tabular-nums">{recoverySeconds ?? 120} s</strong>
          {recovery.reason ? ` · ${recovery.reason}` : ""}
        </span>
      ) : recovery?.status === "BLOCKED_UNSAFE_REPLAY" ? (
        <span data-zaicode-recovery-view="blocked-unsafe-replay">
          Blocked by replay safety: {recovery.reason ?? "Committed output cannot be replayed without anchor."}
        </span>
      ) : recovery?.status === "BLOCKED_UNKNOWN_OUTCOME" ? (
        <span data-zaicode-recovery-view="blocked-unknown-outcome">
          Blocked: unknown outcome of previous operation.
        </span>
      ) : recovery?.status === "RECOVERING" ? (
        <span data-zaicode-recovery-view="recovering">
          Autonomous recovery in progress...
        </span>
      ) : state.nextAt && seconds !== null ? (
        <span>
          Auto-retry in <strong className="font-normal text-foreground tabular-nums">{seconds} s</strong> · attempt{" "}
          <span className="tabular-nums">
            {state.attempts + 1}/{state.maxAttempts}
          </span>
        </span>
      ) : state.blockedBy === "quota" ? (
        <span data-zaicode-retry-blocked="quota">
          Usage limit: nothing retries by itself, asking again does not lift it. Retry now tries once.
        </span>
      ) : state.blockedBy === "committed-output" ? (
        <span data-zaicode-retry-blocked="committed-output">
          <span className="text-foreground">This turn was cut off after it had already produced output.</span>{" "}
          Resending it would repeat work it already did, so nothing retries by itself. Retry now sends it
          on the record that the earlier output is kept.
        </span>
      ) : state.blockedBy === "invalid-request" ? (
        <span data-zaicode-retry-blocked="invalid-request">
          {state.blockedStatus ?? "This request cannot be resent unchanged. Preparing a compatible request."}
        </span>
      ) : state.blockedBy === "auto-off" ? (
        <span data-zaicode-retry-blocked="auto-off">
          Auto retry is off here: nothing retries by itself. Retry now, or click the retry switch to
          turn it on for this project.
        </span>
      ) : state.exhausted ? (
        <span className="text-destructive">
          Auto-retry gave up after {state.maxAttempts} attempts.
        </span>
      ) : !state.effectiveEnabled ? (
        <span>Auto-retry is off.</span>
      ) : (
        <span>Auto-retry stopped for this error.</span>
      )}
      <span className="ml-auto flex items-center gap-1">
        {state.available ? (
          <button
            type="button"
            className="border border-border px-1.5 text-foreground hover:bg-hover"
            onClick={state.retryNow}
          >
            Retry now
          </button>
        ) : null}
        {/* Reachable whenever a retry is live, not only while the countdown runs:
            an exhausted notice used to leave the operator with no stop at all. */}
        {state.available ? (
          <button
            type="button"
            className="border border-border px-1.5 hover:bg-hover hover:text-foreground"
            onClick={state.stop}
            title="Stop retrying this error (the next new error arms it again)"
          >
            Stop auto-retry
          </button>
        ) : null}
        <ZaicodeAutoRetryButton projectKey={state.projectKey ?? ""} sessionId={state.sessionId} />
        <button
          type="button"
          className="flex size-6 items-center justify-center border border-border hover:bg-hover hover:text-foreground"
          onClick={close}
          title="Close this notice and stop auto-retry for this error"
          aria-label="Close this notice and stop auto-retry for this error"
          data-zaicode-auto-retry-close
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
