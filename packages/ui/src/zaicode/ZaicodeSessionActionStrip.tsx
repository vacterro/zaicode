import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCheck, FastForward } from "lucide-react";
import { resolveZaicodeAutoPolicy } from "@zcode/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import {
  ZaicodeHomeProjectProbes,
  useZaicodeHomeProjectInputs,
  useZaicodeHomeProjects,
} from "./home/ZaicodeHomeFleet.js";
import {
  describeZaicodeContinueStep,
  nextZaicodeDoneSession,
  planZaicodeContinueAll,
  runZaicodeContinuePlan,
  useZaicodeSessionBriefs,
  zaicodeDoneUnseen,
  type ZaicodeContinuePlan,
  type ZaicodeContinueStep,
  type ZaicodeSessionBrief,
} from "./zaicodeContinue.js";
import { registerZaicodeHotkeyHandler } from "./zaicodeHotkeys.js";
import { useZaicodeMainSessions, zaicodeMainSessionKey } from "./zaicodeMainSession.js";
import { ZaicodeRightClickSettings } from "./ZaicodePrefControls.js";
import { openZaicodeSession, useZaicodeSessionNav } from "./zaicodeSessionNav.js";
import { playZaicodeSound } from "./zaicodeSoundBus.js";
import { zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
import { zaicodeContinueStepKey } from "./zaicodeContinueFailure.js";
import {
  clearAllZaicodeContinueIncidents,
  clearZaicodeContinueIncident,
  isZaicodeContinueStepQuarantined,
  recordZaicodeContinueIncident,
} from "./zaicodeContinueIncidents.js";
import { resolveZaicodeServices } from "./zaicodeServices.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";
import { ZaicodeRetryLedgerChip } from "./ZaicodeRetryLedgerChip.js";
import { ZaicodeProjectAutomationControls } from "./ZaicodeReviewerSettings.js";

/**
 * Two big sidebar buttons (SRC-043):
 * - CONTINUE ALL: the smart plan of zaicodeContinue.ts -- interrupted goals,
 *   failed turns, SAIPEN projects with open tickets; never a finished
 *   session, a running one, a switched-off project or a waiting question.
 * - DONE: the oldest finished session you have not looked at yet; opening it
 *   marks it seen, so the next press lands on the next one.
 * Right-click either one for the full list behind it.
 */

function planTooltip(plan: ZaicodeContinuePlan): string {
  const lines = plan.steps.length
    ? plan.steps.map(describeZaicodeContinueStep)
    : [
        "Nothing to continue: no stopped goal, no failed turn, no SAIPEN project with open tickets.",
      ];
  if (plan.skipped.length > 0)
    lines.push("", "Left alone:", ...plan.skipped.map((entry) => `${entry.name}: ${entry.why}`));
  return lines.join("\n");
}

function sessionLine(session: ZaicodeSessionBrief): string {
  const project =
    session.workspacePath
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) ?? session.workspacePath;
  return `${project} · ${session.title}`;
}

export function ZaicodeSessionActionStrip({ workspaceKey = "", projectName = "" }: {
  workspaceKey?: string;
  projectName?: string;
}) {
  const accessor = useOptionalBaseWorkspaceServices();
  const audits = accessor ? (resolveZaicodeServices(accessor)?.audits ?? null) : null;
  const auto = useZaicodeAuditStore();
  const projects = useZaicodeHomeProjectInputs();
  const rows = useZaicodeHomeProjects((state) => state.rows);
  const sessions = useZaicodeSessionBriefs((state) => state.sessions);
  const activeTaskId = useZaicodeSessionNav((state) => state.activeTaskId);
  const [running, setRunning] = useState(false);
  const autoBusy = useRef(false);
  const autoSignature = useRef("");
  const autoRetryAt = useRef(0);
  const autoRetryOnly = useRef<ZaicodeContinueStep[] | null>(null);
  /** T-735: same failure signature must not produce the same toast again. */
  const autoIncidentSignature = useRef("");

  useEffect(() => {
    if (audits) void auto.refresh(audits);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh is a stable store action
  }, [audits]);

  const plan = useMemo(
    () =>
      planZaicodeContinueAll(
        projects.map((project) => {
          const row = rows[project.key];
          return {
            key: project.key,
            name: project.name,
            disabled: row?.disabled ?? false,
            hasSaipen: row?.hasSaipen ?? false,
            state: row?.state ?? null,
            mainSessionId: row?.mainSessionId ?? null,
          };
        }),
        sessions,
      ),
    [projects, rows, sessions],
  );
  const done = useMemo(() => zaicodeDoneUnseen(sessions), [sessions]);
  // SRC-044: cut off mid-turn is never DONE; listed apart so it is not lost either.
  const interrupted = useMemo(() => sessions.filter((session) => session.interrupted), [sessions]);
  const resolveHandle = useCallback(
    (projectKey: string) => {
      const project = projects.find((candidate) => candidate.key === projectKey);
      return project ? zaicodeContinueHandleFor(project) : null;
    },
    [projects],
  );

  // Auto advances a changed project once. The next board or session update
  // arms the next pass; an unchanged snapshot cannot flood a cold host.
  useEffect(() => {
    if (!projects.some((project) => resolveZaicodeAutoPolicy(auto, project.key).smartMode)) {
      autoSignature.current = "";
      autoRetryAt.current = 0;
      autoRetryOnly.current = null;
      return;
    }
    const tick = async () => {
      if (useZaicodeAuditStore.getState().policySaving || autoBusy.current || Date.now() < autoRetryAt.current) return;
      const steps = plan.steps.filter((step) => {
        if (!step.autoEligible) return false;
        if (!resolveZaicodeAutoPolicy(useZaicodeAuditStore.getState(), step.projectKey).smartMode) return false;
        const sessionUpdatedAt =
          step.kind === "session"
            ? (sessions.find((item) => item.sessionId === step.sessionId)?.updatedAt ?? null)
            : null;
        return !isZaicodeContinueStepQuarantined(zaicodeContinueStepKey(step), sessionUpdatedAt);
      });
      if (steps.length === 0) return;
      const signature = JSON.stringify([
        auto.runId,
        steps,
        steps.map((step) => {
          const row = rows[step.projectKey];
          const session =
            step.kind === "session"
              ? sessions.find((item) => item.sessionId === step.sessionId)
              : null;
          return [row?.lastAction, row?.openTickets, row?.phase, session?.updatedAt];
        }),
      ]);
      if (signature !== autoSignature.current) autoRetryOnly.current = null;
      else if (autoRetryOnly.current === null) return;
      autoSignature.current = signature;
      autoBusy.current = true;
      try {
        const suspended: ZaicodeContinueStep[] = [];
        const attemptedSteps = autoRetryOnly.current ?? steps;
        const outcome = await runZaicodeContinuePlan(
          { steps: attemptedSteps, skipped: plan.skipped },
          resolveHandle,
          // 关闭 Auto 或停用项目时，已排队的后续步骤也不能继续发送。
          (step) => {
            const current = useZaicodeAuditStore.getState();
            // 设置仍在确认时保留未发送步骤；成功或失败后不能吞掉其他项目的续跑。
            if (current.policySaving) { suspended.push(step); return false; }
            return resolveZaicodeAutoPolicy(current, step.projectKey).smartMode &&
              !useZaicodeHomeProjects.getState().rows[step.projectKey]?.disabled;
          },
        );
        for (const started of outcome.started) {
          const project = projects.find((candidate) => candidate.key === started.projectKey);
          if (project)
            useZaicodeMainSessions
              .getState()
              .setMain(zaicodeMainSessionKey(project.path, project.identity), started.sessionId);
        }
        if (outcome.failed.length > 0) {
          // T-735: only a retryable answer may be sent again. A structural one
          // (session missing, wrong workspace, authority) would fail forever
          // and, worse, hide the real diagnostic behind a repeating toast.
          const retrySteps = outcome.failedDetails
            .filter((detail) => detail.retryable)
            .map((detail) => detail.step);
          const retryPlanned = retrySteps.length > 0 || suspended.length > 0;
          autoRetryOnly.current = retryPlanned ? [...retrySteps, ...suspended] : null;
          autoRetryAt.current = retryPlanned ? Date.now() + 60_000 : 0;
          const signature = outcome.failedDetails
            .map(
              (detail) =>
                `${detail.step.kind === "session" ? detail.step.sessionId : detail.step.projectKey}:${detail.classification}`,
            )
            .sort()
            .join("|");
          for (const detail of outcome.failedDetails) {
            if (!detail.retryable) {
              const stepKey = zaicodeContinueStepKey(detail.step);
              const sessionId = detail.step.kind === "session" ? detail.step.sessionId : null;
              const observedUpdatedAt =
                sessionId !== null
                  ? (sessions.find((item) => item.sessionId === sessionId)?.updatedAt ?? null)
                  : null;
              recordZaicodeContinueIncident({
                stepKey,
                sessionId,
                projectKey: detail.step.projectKey,
                classification: detail.classification,
                operatorAction: detail.operatorAction,
                observedUpdatedAt,
                recordedAt: Date.now(),
              });
            }
          }
          const failedKeys = new Set(outcome.failedDetails.map((detail) => zaicodeContinueStepKey(detail.step)));
          for (const step of attemptedSteps) {
            if (!failedKeys.has(zaicodeContinueStepKey(step))) {
              clearZaicodeContinueIncident(zaicodeContinueStepKey(step));
            }
          }
          if (signature !== autoIncidentSignature.current) {
            autoIncidentSignature.current = signature;
            const lines = outcome.failedDetails.map(
              (detail) =>
                `${describeZaicodeContinueStep(detail.step)}: ${detail.classification}${
                  detail.retryable ? " (retrying in 60 s)" : ""
                } — ${detail.operatorAction}`,
            );
            toast(`Auto could not continue:\n${lines.join("\n")}`, {
              variant: "warning",
              durationMs: 15_000,
            });
          }
        } else {
          autoIncidentSignature.current = "";
          for (const step of attemptedSteps) {
            clearZaicodeContinueIncident(zaicodeContinueStepKey(step));
          }
          autoRetryOnly.current = suspended.length ? suspended : null;
          autoRetryAt.current = 0;
        }
      } catch (error) {
        autoRetryOnly.current = null;
        autoRetryAt.current = Date.now() + 60_000;
        toast(`Auto failed: ${error instanceof Error ? error.message : String(error)}`, {
          variant: "warning",
          durationMs: 10_000,
        });
      } finally {
        autoBusy.current = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 15_000);
    return () => window.clearInterval(timer);
  }, [auto.smartMode, auto.autoProjects, auto.policySaving, auto.runId, plan, projects, rows, sessions, resolveHandle]);

  const continueAll = async () => {
    if (running || plan.steps.length === 0) return;
    // Handoff 31 (§4): explicit operator action clears durable quarantine so the operator can retry.
    clearAllZaicodeContinueIncidents();
    setRunning(true);
    playZaicodeSound("ui.toggle");
    try {
      const outcome = await runZaicodeContinuePlan(plan, resolveHandle);
      for (const started of outcome.started) {
        const project = projects.find((candidate) => candidate.key === started.projectKey);
        if (project) {
          useZaicodeMainSessions
            .getState()
            .setMain(zaicodeMainSessionKey(project.path, project.identity), started.sessionId);
        }
      }
      const head = `CONTINUE ALL: ${outcome.sent.length} continued${outcome.failed.length ? `, ${outcome.failed.length} failed` : ""}`;
      toast([head, ...outcome.sent, ...outcome.failed].join("\n"), {
        durationMs: 10_000,
        ...(outcome.failed.length ? { variant: "warning" as const } : {}),
      });
    } finally {
      setRunning(false);
    }
  };

  const openNextDone = () => {
    const next = nextZaicodeDoneSession(done, activeTaskId);
    if (!next) return false;
    return openZaicodeSession({
      sessionId: next.sessionId,
      title: next.title,
      workspacePath: next.workspacePath,
      ...(next.workspaceIdentity ? { workspaceIdentity: next.workspaceIdentity } : {}),
    });
  };

  // Hotkeys read the latest plan / list through refs (the handlers register once).
  const actionsRef = useRef({ continueAll, openNextDone });
  actionsRef.current = { continueAll, openNextDone };
  useEffect(() => {
    const offs = [
      registerZaicodeHotkeyHandler(
        "session.nextDone",
        () => void actionsRef.current.openNextDone(),
      ),
      registerZaicodeHotkeyHandler(
        "session.continueAll",
        () => void actionsRef.current.continueAll(),
      ),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  const big =
    "flex min-h-9 h-auto min-w-0 items-center justify-center gap-1.5 border px-2 py-1 text-ui-sm font-semibold leading-tight disabled:cursor-default disabled:opacity-45";
  const count = (value: number) => <span className="tabular-nums">{value}</span>;

  return (
    <>
      {/* The verdicts CONTINUE ALL needs (SAIPEN open tickets, MAIN, switched off), shared with SAIHOME. */}
      <ZaicodeHomeProjectProbes projects={projects} />
      <div
        className="grid grid-cols-2 gap-1 px-2 pb-1.5 @min-[400px]/workspace-sidebar:grid-cols-[minmax(0,1fr)_auto_auto]"
        data-zaicode-session-actions=""
        data-zaicode-help="continue"
      >
        <ZaicodeRightClickSettings
          title="CONTINUE ALL — what it will do"
          preferenceKey="sessionActions"
          panel={<pre className="whitespace-pre-wrap text-foreground">{planTooltip(plan)}</pre>}
          className="col-span-2 flex w-full min-w-0 @min-[400px]/workspace-sidebar:col-span-1"
        >
          <button
            type="button"
            className={cn(
              big,
              "w-full",
              plan.steps.length > 0
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground hover:bg-hover"
                : "border-border text-foreground-subtle",
            )}
            disabled={running || plan.steps.length === 0}
            title={`${planTooltip(plan)}\n\nRight-click: the same list · Alt+Click a session: continue just that one`}
            onClick={() => void continueAll()}
            data-zaicode-continue-all={plan.steps.length}
          >
            <FastForward className="size-4 shrink-0" />
            <span className="truncate">{running ? "CONTINUING…" : "CONTINUE ALL"}</span>
            {plan.steps.length > 0 ? count(plan.steps.length) : null}
          </button>
        </ZaicodeRightClickSettings>
        <ZaicodeProjectAutomationControls
          audits={audits}
          className={big}
          workspaceKey={workspaceKey}
          projectName={projects.find((project) => project.key === workspaceKey)?.name ?? projectName}
        />
        <ZaicodeRightClickSettings
          title="Finished, not seen yet"
      preferenceKey="sessionActions"
          align="end"
          panel={
            done.length === 0 && interrupted.length === 0 ? (
              <span className="text-foreground-subtle">
                Nothing new: every finished session has been seen.
              </span>
            ) : (
              <div className="flex flex-col">
                {done.map((session) => (
                  <button
                    key={session.sessionId}
                    type="button"
                    className="truncate px-1 py-0.5 text-left text-foreground hover:bg-hover"
                    onClick={() =>
                      openZaicodeSession({
                        sessionId: session.sessionId,
                        title: session.title,
                        workspacePath: session.workspacePath,
                        ...(session.workspaceIdentity
                          ? { workspaceIdentity: session.workspaceIdentity }
                          : {}),
                      })
                    }
                  >
                    {sessionLine(session)}
                  </button>
                ))}
                {interrupted.length > 0 ? (
                  <>
                    <span className="mt-1 border-t border-border px-1 pt-1 text-[#e0a03c]">
                      INTERRUPTED — cut off mid-turn, not DONE (CONTINUE ALL / ▶ continues them)
                    </span>
                    {interrupted.map((session) => (
                      <button
                        key={session.sessionId}
                        type="button"
                        className="truncate px-1 py-0.5 text-left text-foreground hover:bg-hover"
                        onClick={() =>
                          openZaicodeSession({
                            sessionId: session.sessionId,
                            title: session.title,
                            workspacePath: session.workspacePath,
                            ...(session.workspaceIdentity
                              ? { workspaceIdentity: session.workspaceIdentity }
                              : {}),
                          })
                        }
                      >
                        ‖ {sessionLine(session)}
                      </button>
                    ))}
                  </>
                ) : null}
              </div>
            )
          }
        >
          <button
            type="button"
            className={cn(
              big,
              done.length > 0
                ? "border-[var(--color-success)] text-[var(--color-success)] hover:bg-hover"
                : "border-border text-foreground-subtle",
            )}
            disabled={done.length === 0}
            title={
              done.length > 0
                ? `Open the next finished session you have not seen (oldest first):\n${done.map(sessionLine).join("\n")}\n\nRight-click: pick one`
                : "Nothing new: every finished session has been seen."
            }
            onClick={() => void openNextDone()}
            data-zaicode-next-done={done.length}
          >
            <CheckCheck className="size-4 shrink-0" />
            DONE
            {count(done.length)}
            {interrupted.length > 0 ? (
              <span
                className="text-ui-xs font-normal text-[#e0a03c]"
                title={`${interrupted.length} interrupted (not DONE)`}
              >
                ‖{interrupted.length}
              </span>
            ) : null}
          </button>
        </ZaicodeRightClickSettings>
      </div>
      {/* SRC-082: every automatic retry that is scheduled, and one button that stops them all. */}
      <ZaicodeRetryLedgerChip />
    </>
  );
}
