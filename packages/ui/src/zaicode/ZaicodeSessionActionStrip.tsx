import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FastForward } from "lucide-react";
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
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeRetryLedgerChip } from "./ZaicodeRetryLedgerChip.js";
import { ZaicodeAutomationStatusButton } from "./ZaicodeAutomationStatusButton.js";
import { ZaicodeSidebarBlock } from "./ZaicodeSidebarBlocks.js";
import { useZaicodeSidebarPrefs } from "./zaicodeSidebarPrefs.js";

/**
 * One sidebar row (SRC-043, calm pass; T-51 put both on it):
 * - CONTINUE ALL: the smart plan of zaicodeContinue.ts --
 *   interrupted goals, failed turns, SAIPEN projects with open tickets;
 *   never a finished session, a running one, a switched-off project or a
 *   waiting question. Right-click: the full plan behind it.
 *   With nothing to continue it waits in the status panel, not on the row.
 * - "DONE 0 ▾": reads at a glance and opens the AUTO + REV
 *   switches and the DONE inbox (ZaicodeAutomationStatusButton) — DONE
 *   still opens the oldest finished session you have not looked at yet;
 *   opening it marks it seen, so the next press lands on the next one.
 *
 * T-802: `automationView` folds both into the status line (CONTINUE ALL moves
 * into its panel) or hides them. Auto itself, the hotkeys, the project probes
 * and the retry chip belong to this component and run in every view.
 */

type ZaicodeContinueFmt = (id: string, values?: Record<string, string | number>) => string;

function planTooltip(
  plan: ZaicodeContinuePlan,
  fmt: ZaicodeContinueFmt,
): string {
  const lines = plan.steps.length
    ? plan.steps.map((step) => describeZaicodeContinueStep(step, fmt))
    : [fmt("zaicode.continueAll.nothingToContinue")];
  if (plan.skipped.length > 0)
    lines.push(
      "",
      fmt("zaicode.continueAll.leftAloneHeading"),
      ...plan.skipped.map((entry) =>
        entry.whyId ? `${entry.name}: ${fmt(entry.whyId, entry.whyValues)}` : `${entry.name}: ${entry.why}`,
      ),
    );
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
  const { intl } = useZCodeIntl();
  const fmt: ZaicodeContinueFmt = (id, values) => intl.formatMessage({ id }, values);
  const accessor = useOptionalBaseWorkspaceServices();
  const audits = accessor ? (resolveZaicodeServices(accessor)?.audits ?? null) : null;
  const auto = useZaicodeAuditStore();
  const projects = useZaicodeHomeProjectInputs();
  const rows = useZaicodeHomeProjects((state) => state.rows);
  const sessions = useZaicodeSessionBriefs((state) => state.sessions);
  const activeTaskId = useZaicodeSessionNav((state) => state.activeTaskId);
  const view = useZaicodeSidebarPrefs((state) => state.automationView);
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
                `${describeZaicodeContinueStep(detail.step, fmt)}: ${detail.classification}${
                  detail.retryable ? fmt("zaicode.continueAll.retryingSuffix") : ""
                } — ${detail.operatorAction}`,
            );
            toast(fmt("zaicode.continueAll.autoCouldNot", { lines: lines.join("\n") }), {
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
        toast(fmt("zaicode.continueAll.autoFailedToast", { error: error instanceof Error ? error.message : String(error) }), {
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
      const head = `${fmt("zaicode.continueAll.headLine", { sent: outcome.sent.length })}${outcome.failed.length ? fmt("zaicode.continueAll.headFailedSuffix", { count: outcome.failed.length }) : ""}`;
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

  // A button that can do nothing takes no row: it waits in the status panel until a run needs it.
  const folded = view === "summary" || (plan.steps.length === 0 && !running);
  const big =
    "flex min-h-7 h-auto min-w-0 items-center justify-center gap-1.5 border px-2 py-0.5 text-ui-sm font-semibold leading-tight disabled:cursor-default disabled:opacity-45";
  const count = (value: number) => <span className="tabular-nums">{value}</span>;

  const continueButton = (
    <ZaicodeRightClickSettings
      title={fmt("zaicode.continueAll.settingsTitle")}
      preferenceKey="sessionActions"
      panel={<pre className="whitespace-pre-wrap text-foreground">{planTooltip(plan, fmt)}</pre>}
      className={cn("flex min-w-0", folded ? "w-full" : "flex-1")}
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
        title={`${planTooltip(plan, fmt)}${fmt("zaicode.continueAll.buttonTitleSuffix")}`}
        onClick={() => void continueAll()}
        data-zaicode-continue-all={plan.steps.length}
      >
        <FastForward className="size-4 shrink-0" />
        <span className="truncate">{running ? fmt("zaicode.continueAll.continuingWord") : fmt("zaicode.continueAll.buttonWord")}</span>
        {plan.steps.length > 0 ? count(plan.steps.length) : null}
      </button>
    </ZaicodeRightClickSettings>
  );

  return (
    <>
      {/* The verdicts CONTINUE ALL needs (SAIPEN open tickets, MAIN, switched off), shared with SAIHOME. */}
      <ZaicodeHomeProjectProbes projects={projects} />
      {view === "hidden" ? null : (
        <ZaicodeSidebarBlock block="automationView">
          <div
            className="flex min-w-0 items-stretch gap-1 px-2 pb-1.5"
            data-zaicode-session-actions=""
            data-zaicode-automation-view={view}
            data-zaicode-help="continue"
          >
            {folded ? null : continueButton}
            <ZaicodeAutomationStatusButton
              audits={audits}
              workspaceKey={workspaceKey}
              projectName={projects.find((project) => project.key === workspaceKey)?.name ?? projectName}
              done={done}
              interrupted={interrupted}
              sessionLine={sessionLine}
              onOpenNextDone={openNextDone}
              {...(folded ? { lead: continueButton, continuable: plan.steps.length } : {})}
            />
          </div>
        </ZaicodeSidebarBlock>
      )}
      {/* SRC-082: every automatic retry that is scheduled, and one button that stops them all. */}
      <ZaicodeRetryLedgerChip />
    </>
  );
}
