import { useEffect, useState } from "react";
import { RotateCw, X } from "lucide-react";
import type { ZaicodeAutoRetryState } from "./zaicodeAutoRetry.js";
import { ZaicodeAutoRetryButton } from "./ZaicodeAutoRetryButton.js";
import { getZaicodeRecoveryStatus } from "./zaicodeBackgroundSupervisor.js";
import { useZaicodeSecondNow } from "./zaicodeSecondClock.js";
import { useZaicodeSessionBriefs } from "./zaicodeContinue.js";
import { useZaicodeNoRoute } from "./zaicodeRecoverySwitch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** One line under the error banner: when the next automatic retry happens, and how to stop it. */
export function ZaicodeAutoRetryNotice({ state }: { state: ZaicodeAutoRetryState }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  // SRC-610:R001: the shared clock, subscribed only while a retry counts down.
  const [live, setLive] = useState(false);
  const now = useZaicodeSecondNow(live);
  const briefs = useZaicodeSessionBriefs((s) => s.sessions);
  useZaicodeNoRoute((s) => (state.sessionId ? s.episodes[state.sessionId] : undefined));
  const brief = state.sessionId ? briefs.find((b) => b.sessionId === state.sessionId) : null;
  const recovery = brief ? getZaicodeRecoveryStatus(brief, { now }) : null;
  const reason = recovery?.why ? fmt(recovery.why.id, recovery.why.values) : null;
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
          {fmt("zaicode.autoRetryNotice.waitingProvider", { route: recovery.lastFailedRoute ?? fmt("zaicode.autoRetryNotice.currentRoute") })}{" "}
          <strong className="font-normal text-foreground tabular-nums">{fmt("zaicode.autoRetryNotice.secondsWord", { seconds: recoverySeconds ?? 120 })}</strong>
          {reason ? fmt("zaicode.autoRetryNotice.reasonSuffix", { reason }) : ""}
        </span>
      ) : recovery?.status === "WAITING_ROUTE" ? (
        <span data-zaicode-recovery-view="waiting-route">{reason}</span>
      ) : recovery?.status === "WAITING_AUTHORIZATION" ? (
        <span data-zaicode-recovery-view="waiting-authorization">
          {fmt("zaicode.autoRetryNotice.waitingAuth", { reason: reason ?? fmt("zaicode.autoRetryNotice.operatorRequiredWord") })}
        </span>
      ) : recovery?.status === "SWITCHING_ROUTE" ? (
        <span data-zaicode-recovery-view="switching-route">
          {fmt("zaicode.autoRetryNotice.switchingRoute", { route: recovery.selectedRoute ?? "" })}
          {reason ? fmt("zaicode.autoRetryNotice.reasonSuffix", { reason }) : ""}
        </span>
      ) : recovery?.status === "WAITING_QUOTA_RESET" ? (
        <span data-zaicode-recovery-view="waiting-quota-reset">
          {fmt("zaicode.autoRetryNotice.waitingQuota")}{" "}
          <strong className="font-normal text-foreground tabular-nums">{fmt("zaicode.autoRetryNotice.secondsWord", { seconds: recoverySeconds ?? 120 })}</strong>
          {reason ? fmt("zaicode.autoRetryNotice.reasonSuffix", { reason }) : ""}
        </span>
      ) : recovery?.status === "BLOCKED_UNSAFE_REPLAY" ? (
        <span data-zaicode-recovery-view="blocked-unsafe-replay">
          {fmt("zaicode.autoRetryNotice.blockedReplay", { reason: reason ?? fmt("zaicode.autoRetryNotice.committedAnchor") })}
        </span>
      ) : recovery?.status === "BLOCKED_UNKNOWN_OUTCOME" ? (
        <span data-zaicode-recovery-view="blocked-unknown-outcome">{fmt("zaicode.autoRetryNotice.blockedUnknown")}</span>
      ) : recovery?.status === "RECOVERING" ? (
        <span data-zaicode-recovery-view="recovering">{fmt("zaicode.autoRetryNotice.recoveringNow")}</span>
      ) : recovery?.status === "INTERRUPTED" ? (
        <span data-zaicode-recovery-view="interrupted">{reason}</span>
      ) : state.nextAt && seconds !== null ? (
        <span>{fmt("zaicode.autoRetryNotice.autoRetryIn", { seconds, attempt: state.attempts + 1, max: state.maxAttempts })}</span>
      ) : state.blockedBy === "quota" ? (
        <span data-zaicode-retry-blocked="quota">{fmt("zaicode.autoRetryNotice.quotaBlocked")}</span>
      ) : state.blockedBy === "committed-output" ? (
        <span data-zaicode-retry-blocked="committed-output">{fmt("zaicode.autoRetryNotice.committedBlocked")}</span>
      ) : state.blockedBy === "invalid-request" ? (
        <span data-zaicode-retry-blocked="invalid-request">
          {state.blockedWhy
            ? fmt(state.blockedWhy.id, state.blockedWhy.values)
            : fmt("zaicode.autoRetryNotice.invalidFallback")}
        </span>
      ) : state.blockedBy === "auto-off" ? (
        <span data-zaicode-retry-blocked="auto-off">{fmt("zaicode.autoRetryNotice.autoOffBlocked")}</span>
      ) : state.exhausted ? (
        <span className="text-destructive">{fmt("zaicode.autoRetryNotice.gaveUp", { count: state.maxAttempts })}</span>
      ) : !state.effectiveEnabled ? (
        <span>{fmt("zaicode.autoRetryNotice.isOff")}</span>
      ) : (
        <span>{fmt("zaicode.autoRetryNotice.stoppedForError")}</span>
      )}
      <span className="ml-auto flex items-center gap-1">
        {state.available ? (
          <button
            type="button"
            className="border border-border px-1.5 text-foreground hover:bg-hover"
            onClick={state.retryNow}
          >
            {fmt("zaicode.autoRetryNotice.retryNow")}
          </button>
        ) : null}
        {/* Reachable whenever a retry is live, not only while the countdown runs:
            an exhausted notice used to leave the operator with no stop at all. */}
        {state.available ? (
          <button
            type="button"
            className="border border-border px-1.5 hover:bg-hover hover:text-foreground"
            onClick={state.stop}
            title={fmt("zaicode.autoRetryNotice.stopThisError")}
          >
            {fmt("zaicode.autoRetryNotice.stopAutoRetry")}
          </button>
        ) : null}
        <ZaicodeAutoRetryButton projectKey={state.projectKey ?? ""} sessionId={state.sessionId} />
        <button
          type="button"
          className="flex size-6 items-center justify-center border border-border hover:bg-hover hover:text-foreground"
          onClick={close}
          title={fmt("zaicode.autoRetryNotice.closeStop")}
          aria-label={fmt("zaicode.autoRetryNotice.closeStop")}
          data-zaicode-auto-retry-close
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
