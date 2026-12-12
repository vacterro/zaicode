import { useCallback, useEffect, useMemo, useState } from "react";
import { Play, Pause, ShieldCheck, Square, Zap } from "lucide-react";
import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditAutopilotMode,
  ZaicodeAuditInteractionRecord,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import type { ZaicodeServices } from "./zaicodeServices.js";
import { AutomationSwitchToggle } from "../settings/AutomationSwitchToggle.js";
import {
  zaicodeA3ProjectSummary,
  zaicodeAuditAutopilotEventHistory,
  zaicodeAuditAutopilotGrantSummary,
  zaicodeAuditAutopilotIsLive,
  zaicodeAuditAutopilotRows,
  zaicodeAuditAutopilotStartPlan,
  type ZaicodeA3ProjectSummary,
  type ZaicodeAuditAutopilotRow,
} from "./zaicodeAuditAutopilotView.js";
import { readZaicodeKnownProjects } from "./zaicodeScheduler.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * A3 Quick3 autopilot in the existing Audits tab (T-427, SRC-318).
 *
 * This panel is a control plane, not a driver: it starts one campaign per
 * operator Start, shows what the parent recorded, and can pause, resume, stop
 * or re-ask SAIPEN for the grant. It deliberately never calls `step()`. The
 * clocks that advance a campaign are the host's authoritative terminal outcome
 * and, for a wait on another harness, the host heartbeat -- both call the same
 * locked `step()`. Polling below only MIRRORS the durable record for display.
 */

const POLL_MS = 4000;

const STATE_CLASS: Record<ZaicodeAuditAutopilotRow["state"], string> = {
  RUNNING: "border-blue-600/70 text-blue-300",
  PUBLISHING: "border-purple-600/70 text-purple-300",
  WAITING_EXECUTOR: "border-cyan-700/60 text-cyan-300",
  RE_AUDITING: "border-indigo-600/70 text-indigo-300",
  QUIESCENT: "border-emerald-600/70 text-emerald-300",
  PAUSED: "border-yellow-700/60 text-yellow-300",
  STOPPED: "border-zinc-700 text-zinc-400",
  CLEAN_VERIFIED: "border-green-700/70 text-green-300",
  NO_PROGRESS: "border-red-700/70 text-red-300",
  BLOCKED: "border-red-700/70 text-red-300",
  WAITING_AUTHORIZATION: "border-amber-600/70 text-amber-300",
};

function newOperationId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") return `autopilot-${cryptoApi.randomUUID()}`;
  return `autopilot-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function ZaicodeAuditAutopilotPanel({

  services,
  workspace,
}: {
  services: ZaicodeServices;
  workspace: { workspaceKey: string; workspacePath: string };
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const autopilots = services.autopilots;
  /**
   * The audit campaigns the autopilot's iterations point at. Read through the
   * existing audit store rather than a new fetch: it already polls, and showing
   * a model or worker from a second source would be a second truth.
   */
  const auditCampaigns = useZaicodeAuditStore((state) => state.campaigns);
  const [campaigns, setCampaigns] = useState<ZaicodeAuditAutopilotCampaign[]>([]);
  const [mode, setMode] = useState<ZaicodeAuditAutopilotMode>("UNTIL_CLEAN");
  const [maxIterations, setMaxIterations] = useState("3");
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);

  const currentProjectName = useMemo(() => {
    return workspace.workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? workspace.workspacePath;
  }, [workspace.workspacePath]);

  const summary = useMemo(() => {
    return zaicodeA3ProjectSummary(
      workspace.workspaceKey,
      workspace.workspacePath,
      campaigns,
      auditCampaigns,
    );
  }, [workspace.workspaceKey, workspace.workspacePath, campaigns, auditCampaigns]);

  const handleToggle = async (enabled: boolean) => {
    if (!autopilots) return;
    setToggling(true);
    try {
      const res = await autopilots.setProjectAutopilotEnabled(
        workspace.workspaceKey,
        workspace.workspacePath,
        currentProjectName,
        enabled,
        newOperationId(),
      );
      await refresh();
      toast(fmt("zaicode.auditAutopilotPanel.toggledToast", { state: enabled ? fmt("zaicode.auditAutopilotPanel.enabledWord") : fmt("zaicode.auditAutopilotPanel.disabledWord"), project: currentProjectName, status: res.effectiveStatus.effectiveStatus }));
    } catch (err) {
      toast(fmt("zaicode.auditAutopilotPanel.toggleFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setToggling(false);
    }
  };

  const projects = useMemo(
    () =>
      readZaicodeKnownProjects().map((project) => ({
        workspaceKey: project.key,
        workspacePath: project.path,
        projectName: project.name || (project.path.split(/[\\/]/).filter(Boolean).pop() ?? project.path),
      })),
    [],
  );

  // The active project is always offered, even before it is a known queue project.
  const projectChoices = useMemo(() => {
    if (projects.some((project) => project.workspacePath === workspace.workspacePath)) return projects;
    return [
      {
        workspaceKey: workspace.workspaceKey,
        workspacePath: workspace.workspacePath,
        projectName: workspace.workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? workspace.workspacePath,
      },
      ...projects,
    ];
  }, [projects, workspace.workspaceKey, workspace.workspacePath]);

  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set([workspace.workspacePath]),
  );
  /**
   * Decisions the workflow policy took by itself, read from the same durable
   * journal the host guard writes. Shown as history, never as approvals: the
   * whole point of the record is that no human answered.
   */
  const interactions = services.auditInteractions;
  const [events, setEvents] = useState<ZaicodeAuditInteractionRecord[]>([]);

  const refresh = useCallback(async () => {
    if (!autopilots) return;
    try {
      setCampaigns(await autopilots.list());
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
    if (!interactions) return;
    try {
      setEvents(await interactions.read());
    } catch {
      // History is supplementary: a host too old to answer leaves it empty
      // rather than replacing the campaign view with an error.
      setEvents([]);
    }
  }, [autopilots, interactions]);

  useEffect(() => {
    void refresh();
    if (!autopilots) return;
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refresh();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [autopilots, refresh]);

  if (!autopilots) {
    return (
      <div className="mt-4 border-t border-border pt-3">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <Zap className="size-3 text-foreground-subtle" />
          <span>{fmt("zaicode.auditAutopilotPanel.title")}</span>
        </div>
        <p className="mt-1 text-foreground-subtlest">{fmt("zaicode.auditAutopilotPanel.noServiceNote")}</p>
      </div>
    );
  }

  const toggle = (path: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const start = async () => {
    const plan = zaicodeAuditAutopilotStartPlan({
      mode,
      maxIterations,
      projects: projectChoices.filter((project) => selected.has(project.workspacePath)),
    });
    if (!plan.ok) {
      toast(plan.reasonId ? fmt(plan.reasonId) : plan.reason);
      return;
    }
    setStarting(true);
    try {
      const campaign = await autopilots.start({
        // One operator action, one campaign: the id is minted here, once per
        // click, and the service refuses to create a second campaign for a
        // repeat of the same id.
        operatorActionId: newOperationId(),
        mode: plan.mode,
        maxIterations: plan.maxIterations,
        projects: plan.projects,
      });
      await refresh();
      toast(fmt("zaicode.auditAutopilotPanel.startedToast", { mode: campaign.mode === "UNTIL_CLEAN" ? fmt("zaicode.auditAutopilotPanel.untilCleanMode") : campaign.maxIterations ? fmt("zaicode.auditAutopilotPanel.boundedMode", { count: campaign.maxIterations ?? 0 }) : fmt("zaicode.auditAutopilotPanel.boundedLabel"), projects: campaign.projects.map((project) => project.projectName).join(", ") }));
    } catch (error) {
      toast(fmt("zaicode.auditAutopilotPanel.startFailedToast", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setStarting(false);
    }
  };

  const control = async (
    campaign: ZaicodeAuditAutopilotCampaign,
    action: "pause" | "resume" | "stop",
  ) => {
    setBusy(`${campaign.autopilotId}:${action}`);
    try {
      const updated =
        action === "pause"
          ? await autopilots.pause(campaign.autopilotId)
          : action === "resume"
            ? await autopilots.resume(campaign.autopilotId)
            : await autopilots.stop(campaign.autopilotId);
      await refresh();
      if (updated?.stop && action === "stop") toast(fmt("zaicode.auditAutopilotPanel.stoppedToast", { reason: updated.stop.reason }));
    } catch (error) {
      toast(fmt("zaicode.auditAutopilotPanel.failed", { action, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(null);
    }
  };

  const refreshGrant = async (campaign: ZaicodeAuditAutopilotCampaign) => {
    setBusy(`${campaign.autopilotId}:grant`);
    try {
      // Each project's authority is asked for separately, with that project's
      // own path: SAIPEN is asked about a directory, and its answer for one
      // directory must never be filed under another.
      const answers = await Promise.all(
        campaign.projects.map(async (project) => {
          const answer = await autopilots.refreshGrant(
            campaign.autopilotId,
            project.workspaceKey,
            project.workspacePath,
          );
          return { project, answer };
        }),
      );
      await refresh();
      for (const { project, answer } of answers) {
        toast(
          answer
            ? `${project.projectName}: ${answer.detail}`
            : fmt("zaicode.auditAutopilotPanel.campaignNotFound", { project: project.projectName }),
        );
      }
    } catch (error) {
      toast(fmt("zaicode.auditAutopilotPanel.grantRefreshFailed", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(null);
    }
  };

  const live = campaigns.filter(zaicodeAuditAutopilotIsLive);
  const finished = campaigns.filter((campaign) => !zaicodeAuditAutopilotIsLive(campaign));

  return (
    <div className="mt-4 border-t border-border pt-3" data-zaicode-audit-autopilot>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <Zap className="size-3 text-foreground-subtle" />
          <span>{fmt("zaicode.auditAutopilotPanel.subtitle")}</span>
        </div>
        <span className="text-[10px] text-foreground-subtlest">{fmt("zaicode.auditAutopilotPanel.grantNote")}</span>
      </div>

      {loadError ? (
        <div role="alert" className="mt-2 border border-error/50 bg-error/10 px-2 py-1 text-error">
          {fmt("zaicode.auditAutopilotPanel.loadErrorLine", { error: loadError })}
        </div>
      ) : null}

      {/* Brick D: Authoritative Single-Toggle Control Box */}
      <div
        className="mt-2 rounded border border-border bg-surface/40 p-3"
        data-zaicode-a3-control
        data-zaicode-a3-intent={summary.intent}
        data-zaicode-a3-effective-status={summary.effectiveStatus}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AutomationSwitchToggle
              checked={summary.intent === "ON"}
              onChange={(val) => void handleToggle(val)}
              ariaLabel={fmt("zaicode.auditAutopilotPanel.toggleAria", { project: summary.projectName })}
              color="blue"
            />
            <span className="font-semibold text-foreground">
              {fmt("zaicode.auditAutopilotPanel.intentLine", { intent: summary.intent })}
            </span>
            <span
              className={cn(
                "rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase",
                STATE_CLASS[summary.effectiveStatus as ZaicodeAuditAutopilotRow["state"]] ?? "border-border text-foreground-subtle",
              )}
            >
              {summary.effectiveStatusLabelId ? fmt(summary.effectiveStatusLabelId) : summary.effectiveStatusLabel}
            </span>
            {toggling ? (
              <span className="text-[10px] text-foreground-subtlest italic">{fmt("zaicode.auditAutopilotPanel.updating")}</span>
            ) : null}
          </div>
          {summary.authority ? (
            <div className="text-[11px] text-foreground-subtle">
              <span className="font-medium text-foreground-subtlest">{fmt("zaicode.auditAutopilotPanel.authorityLabel")}</span>
              <span className="font-mono">{summary.authorityId ? fmt(summary.authorityId, summary.authorityValues) : summary.authority}</span>
            </div>
          ) : null}
        </div>

        {/* Detailed 10-field matrix */}
        <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3 md:grid-cols-5 border-t border-border/50 pt-2">
          <div>
            <span className="text-foreground-subtlest block text-[10px] uppercase">{fmt("zaicode.auditAutopilotPanel.colProjectUpper")}</span>
            <span className="font-medium text-foreground truncate block" title={summary.workspacePath}>
              {summary.projectName}
            </span>
          </div>
          <div>
            <span className="text-foreground-subtlest block text-[10px] uppercase">{fmt("zaicode.auditAutopilotPanel.campaignId")}</span>
            <span className="font-mono text-foreground-subtle truncate block">
              {summary.campaignId ? summary.campaignId.slice(0, 12) + "…" : fmt("zaicode.auditAutopilotPanel.noneWord")}
            </span>
          </div>
          <div>
            <span className="text-foreground-subtlest block text-[10px] uppercase">{fmt("zaicode.auditAutopilotPanel.currentIteration")}</span>
            <span className="text-foreground-subtle">{summary.currentIterationId ? fmt(summary.currentIterationId, summary.currentIterationValues) : summary.currentIteration}</span>
          </div>
          <div>
            <span className="text-foreground-subtlest block text-[10px] uppercase">{fmt("zaicode.auditAutopilotPanel.currentStage")}</span>
            <span className="text-foreground-subtle truncate block" title={summary.currentStageId ? fmt(summary.currentStageId, summary.currentStageValues) : summary.currentStage}>
              {summary.currentStageId ? fmt(summary.currentStageId, summary.currentStageValues) : summary.currentStage}
            </span>
          </div>
          <div>
            <span className="text-foreground-subtlest block text-[10px] uppercase">{fmt("zaicode.auditAutopilotPanel.nextAction")}</span>
            <span className="text-foreground-subtle truncate block" title={summary.nextActionId ? fmt(summary.nextActionId) : summary.nextAction}>
              {summary.nextActionId ? fmt(summary.nextActionId) : summary.nextAction}
            </span>
          </div>
          <div>
            <span className="text-foreground-subtlest block text-[10px] uppercase">{fmt("zaicode.auditAutopilotPanel.lastCheckpoint")}</span>
            <span className="text-foreground-subtle">{summary.lastCheckpoint ?? "—"}</span>
          </div>
          <div className="col-span-2">
            <span className="text-foreground-subtlest block text-[10px] uppercase">{fmt("zaicode.auditAutopilotPanel.blockerUpper")}</span>
            <span className={cn("truncate block", summary.blocker ? "text-amber-400 font-medium" : "text-foreground-subtle")} title={summary.blockerId ? fmt(summary.blockerId, summary.blockerValues) : summary.blocker ?? fmt("zaicode.auditAutopilotPanel.noneWord")}>
              {summary.blockerId ? fmt(summary.blockerId, summary.blockerValues) : summary.blocker ?? fmt("zaicode.auditAutopilotPanel.noneWord")}
            </span>
          </div>
        </div>
      </div>

      {/* Start: one operator action, one durable campaign per project. */}
      <div className="mt-2 rounded border border-border bg-surface/30 p-2">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1">
            <span className="text-foreground-subtle">{fmt("zaicode.auditAutopilotPanel.mode")}</span>
            <select
              className="border border-border bg-surface px-1 py-0.5"
              value={mode}
              disabled={starting}
              onChange={(event) => setMode(event.target.value as ZaicodeAuditAutopilotMode)}
            >
              <option value="UNTIL_CLEAN">{fmt("zaicode.auditAutopilotPanel.untilCleanLabel")}</option>
              <option value="BOUNDED">{fmt("zaicode.auditAutopilotPanel.boundedLabel")}</option>
            </select>
          </label>
          {mode === "BOUNDED" ? (
            <label className="flex items-center gap-1">
              <span className="text-foreground-subtle">{fmt("zaicode.auditAutopilotPanel.maxIterations")}</span>
              <input
                className="w-14 border border-border bg-surface px-1 py-0.5"
                value={maxIterations}
                disabled={starting}
                onChange={(event) => setMaxIterations(event.target.value)}
              />
            </label>
          ) : null}
          <button
            type="button"
            className="border border-border bg-surface px-2 py-0.5 hover:bg-hover disabled:opacity-50"
            disabled={starting || selected.size === 0}
            onClick={() => void start()}
          >
            {starting ? fmt("zaicode.auditAutopilotPanel.starting") : fmt("zaicode.auditAutopilotPanel.startButton", { count: selected.size })}
          </button>
        </div>
        <div className="mt-1.5 grid grid-cols-1 gap-x-4 gap-y-0.5 md:grid-cols-2">
          {projectChoices.map((project) => (
            <label key={project.workspacePath} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={selected.has(project.workspacePath)}
                disabled={starting}
                onChange={() => toggle(project.workspacePath)}
              />
              <span className="truncate text-foreground-subtle">{project.projectName}</span>
            </label>
          ))}
        </div>
        <p className="mt-1 text-[10px] text-foreground-subtlest">{fmt("zaicode.auditAutopilotPanel.cleanNote")}</p>
      </div>

      {live.length === 0 && finished.length === 0 ? (
        <p className="mt-2 border border-dashed border-border p-3 text-center text-foreground-subtlest">{fmt("zaicode.auditAutopilotPanel.noCampaignYet")}</p>
      ) : null}

      <div className="mt-2 flex flex-col gap-2">
        {[...live, ...finished].map((campaign) => {
          const rows = zaicodeAuditAutopilotRows(campaign, auditCampaigns);
          const covered = zaicodeAuditAutopilotGrantSummary(campaign);
          const busyHere = busy?.startsWith(`${campaign.autopilotId}:`) ?? false;
          const history = zaicodeAuditAutopilotEventHistory(campaign, events);
          return (
            <div
              key={campaign.autopilotId}
              className="rounded border border-border bg-surface/20 p-2"
              data-zaicode-autopilot-campaign={campaign.state}
              data-zaicode-autopilot-campaign-id={campaign.autopilotId}
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium text-foreground">
                  {campaign.mode === "UNTIL_CLEAN" ? fmt("zaicode.auditAutopilotPanel.untilCleanShort") : fmt("zaicode.auditAutopilotPanel.boundedShort", { count: campaign.maxIterations ?? 0 })}
                </span>
                <span
                  className={cn(
                    "rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase",
                    STATE_CLASS[campaign.state],
                  )}
                >
                  {campaign.state}
                </span>
                <span className="text-foreground-subtlest">
                  {covered
                    ? covered.projects
                        .map((project) => `${project.projectName} ${project.authoritySource}`)
                        .join(" · ")
                    : fmt("zaicode.auditAutopilotPanel.noGrantRecorded")}
                </span>
                {covered?.checkpointDue ? (
                  <span className="rounded border border-yellow-700/60 px-1 text-[10px] text-yellow-300">
                    {fmt("zaicode.auditAutopilotPanel.checkpointDueBadge")}
                  </span>
                ) : null}
                <div className="ml-auto flex items-center gap-1">
                  {campaign.state === "RUNNING" || campaign.state === "WAITING_EXECUTOR" ? (
                    <button
                      type="button"
                      className="flex items-center gap-1 border border-border bg-surface px-1.5 py-0.5 hover:bg-hover disabled:opacity-50"
                      disabled={busyHere}
                      onClick={() => void control(campaign, "pause")}
                    >
                      <Pause className="size-3" /> {fmt("zaicode.auditAutopilotPanel.pause")}
                    </button>
                  ) : null}
                  {campaign.state === "PAUSED" ? (
                    <button
                      type="button"
                      className="flex items-center gap-1 border border-border bg-surface px-1.5 py-0.5 hover:bg-hover disabled:opacity-50"
                      disabled={busyHere}
                      onClick={() => void control(campaign, "resume")}
                    >
                      <Play className="size-3" /> {fmt("zaicode.auditAutopilotPanel.resume")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="flex items-center gap-1 border border-border bg-surface px-1.5 py-0.5 hover:bg-hover disabled:opacity-50"
                    disabled={busyHere || campaign.state === "STOPPED"}
                    title={fmt("zaicode.auditAutopilotPanel.askSaipenAgain")}
                    onClick={() => void refreshGrant(campaign)}
                  >
                    <ShieldCheck className="size-3" /> {fmt("zaicode.auditAutopilotPanel.refreshGrant")}
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1 border border-error/50 bg-surface px-1.5 py-0.5 text-error hover:bg-hover disabled:opacity-50"
                    disabled={busyHere || campaign.state === "STOPPED"}
                    onClick={() => void control(campaign, "stop")}
                  >
                    <Square className="size-3" /> {fmt("zaicode.auditAutopilotPanel.stop")}
                  </button>
                </div>
              </div>

              <table className="mt-1.5 w-full text-left">
                <thead className="text-[10px] uppercase text-foreground-subtlest">
                  <tr>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.colProject")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.colState")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.colProgress")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.colElapsed")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.colModel")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.colWorker")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.openFindings")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.latestArtifact")}</th>
                    <th className="font-normal">{fmt("zaicode.auditAutopilotPanel.whyStopped")}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.workspaceKey} className="align-top">
                      <td className="pr-2 text-foreground">{row.projectName}</td>
                      <td className="pr-2">
                        <span className={cn("rounded border px-1 text-[10px]", STATE_CLASS[row.state])}>
                          {fmt(row.stateLabelId)}
                        </span>
                      </td>
                      <td className="pr-2 text-foreground-subtle">
                        {fmt(row.iterationId, row.iterationValues)} · {fmt(row.cleanStreakId, row.cleanStreakValues)}
                      </td>
                      <td className="pr-2 text-foreground-subtle">{row.elapsed ?? "—"}</td>
                      <td className="pr-2 text-foreground-subtle">{row.model ?? fmt("zaicode.auditAutopilotPanel.notDispatched")}</td>
                      <td className="pr-2 font-mono text-[10px] text-foreground-subtle">
                        {row.worker ?? "—"}
                      </td>
                      <td className="pr-2 text-foreground-subtle">{row.openFindings}</td>
                      <td className="pr-2 font-mono text-[10px] text-foreground-subtle">
                        {row.latestArtifact ?? "—"}
                      </td>
                      <td className="text-foreground-subtle">
                        {row.stopReason ??
                          (row.waitingOnId ? fmt(row.waitingOnId, row.waitingOnValues) : row.waitingOn) ??
                          (row.needsOperator ? fmt("zaicode.auditAutopilotPanel.needsOperator") : "—")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {/* Automatic continuation decisions. Labelled as policy, never as
                  an approval: nobody answered these questions. */}
              {history.length > 0 ? (
                <div className="mt-1.5 border-t border-border/60 pt-1.5" data-zaicode-autopilot-history>
                  <div className="text-[10px] uppercase text-foreground-subtlest">
                    {fmt("zaicode.auditAutopilotPanel.historyTitle", { count: history.length })}
                  </div>
                  <ul className="mt-0.5 flex flex-col gap-0.5">
                    {history.slice(-6).map((event, index) => (
                      <li
                        key={`${event.at}:${event.wave}:${index}`}
                        className="flex flex-wrap items-baseline gap-x-2 text-[10px] text-foreground-subtle"
                      >
                        <span className="font-mono text-foreground-subtlest">{event.at}</span>
                        <span className="rounded border border-border px-1">{event.wave}</span>
                        <span>{event.classification}</span>
                        <span className="text-foreground-subtlest">→ {event.transition}</span>
                        <span className="text-foreground-subtlest">· {event.decidedById ? fmt(event.decidedById) : event.decidedBy}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
