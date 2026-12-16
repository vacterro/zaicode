/** T-619: Inspector, Tools, Conversations, Audits, Evidence, Settings, and Live Feed sub-panels. */

import { useState } from "react";
import {
  ZAICODE_DIRECTOR_DEFAULT_POLICY_TEXT,
  ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION,
  ZAICODE_DIRECTOR_SAFETY_CONTRACT,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConversationItem,
  type ZaicodeDirectorHostStatusPayload,
  type ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import type { DirectorLiveLane, DirectorLiveProjection } from "./zaicodeDirectorLiveProjection.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { uiLocale } from "@/i18n/activeText.js";
type DirectorFmt = (id: string, values?: Record<string, string | number>) => string;
export function directorReasonText(fmt: DirectorFmt, lane: { reasonId?: string; reasonValues?: Record<string, string | number>; reason?: string }): string {
  if (lane.reason) return lane.reason;
  if (lane.reasonId) return fmt(lane.reasonId, lane.reasonValues);
  return fmt("zaicode.director.reason.blocked");
}
export function directorDeliveryText(fmt: DirectorFmt, raw: string | null | undefined): string {
  if (!raw) return "—";
  if (raw.startsWith("zaicode.director.projection.retryLine|")) {
    const parts = raw.split("|");
    return fmt("zaicode.director.projection.retryLine", { state: parts[1] ?? "", attempts: parts[2] ?? "" });
  }
  return raw;
}


export function formatConsoleTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleTimeString(uiLocale());
}

export function formatConsoleElapsed(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function CopyableId({ label, value }: { label: string; value: string | null | undefined }) {
  const { intl } = useZCodeIntl();
  const [copied, setCopied] = useState(false);
  if (!value) return null;
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="shrink-0 text-foreground-subtlest">{label}</span>
      <span className="min-w-0 truncate font-mono text-ui-caption">{value}</span>
      <button
        type="button"
        className="shrink-0 border border-border bg-background px-1 text-ui-caption"
        data-testid="director-lane-copy"
        onClick={(event) => {
          event.stopPropagation();
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1_200);
          }).catch(() => setCopied(false));
        }}
      >
        {copied ? intl.formatMessage({ id: "zaicode.director.console.copied" }) : intl.formatMessage({ id: "zaicode.director.console.copy" })}
      </button>
    </span>
  );
}

/**
 * SAIHANDOFF XXV §8: the live lanes are the operator's primary view. Readable
 * type, project-first rows, and the decision/action/next-action visible without
 * opening anything; raw UUIDs and hashes move into Details, never into a tiny
 * table column.
 */
export function DirectorLiveLanesSection({
  projection,
  selectedLaneKey,
  onSelectLane,
  disconnected = false,
}: {
  projection: DirectorLiveProjection;
  selectedLaneKey: string | null;
  onSelectLane: (key: string) => void;
  disconnected?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt: DirectorFmt = (id, values) => intl.formatMessage({ id }, values);
  const occupancy = [
    fmt("zaicode.director.console.openIterations", { count: projection.openIterations }),
    fmt("zaicode.director.console.workerJobs", { count: projection.activeWorkerJobs }),
    fmt("zaicode.director.console.modelRequests", { count: projection.activeModelRequests }),
    fmt("zaicode.director.console.waitingAudits", { count: projection.waitingAudits }),
    fmt("zaicode.director.console.waitingExecutors", { count: projection.waitingExecutors }),
    fmt("zaicode.director.console.unconfirmed", { count: projection.unconfirmed }),
  ].join(" · ");
  const limitText = projection.concurrencyMixed
    ? "mixed"
    : projection.concurrencyLimit === null
      ? "∞"
      : String(projection.concurrencyLimit);
  const admission = [
    fmt("zaicode.director.console.admissionMode", { mode: projection.concurrencyMode ?? fmt("zaicode.director.console.none") }),
    fmt("zaicode.director.console.effectiveLimit", { limit: limitText }),
    fmt("zaicode.director.console.enabledProjects", { count: projection.enabledProjectCount }),
    fmt("zaicode.director.console.eligibleQueued", { count: projection.eligibleQueued }),
    fmt("zaicode.director.console.providerBlocked", { count: projection.providerBlocked }),
    ...(projection.adaptiveUnmeasured ? [fmt("zaicode.director.console.adaptiveUnmeasured")] : []),
  ].join(" · ");
  return (
    <section className="border border-border bg-surface p-3" data-testid="director-live-lanes">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-ui-lg font-semibold">{fmt("zaicode.director.console.liveLanes")}</h2>
        <span className="text-ui-sm text-foreground-subtlest" data-testid="director-live-occupancy">
          {fmt("zaicode.director.console.occupancy", { lanes: projection.lanes.length, occupancy, state: disconnected ? fmt("zaicode.director.console.restoredSnapshot") : fmt("zaicode.director.console.live") })}
        </span>
      </div>
      <p className="mt-1 text-ui-sm text-foreground-subtlest" data-testid="director-admission-evidence">
        {fmt("zaicode.director.console.admissionLine", { admission })}
      </p>
      <p className="mt-1 text-ui-sm text-foreground-subtlest">{fmt("zaicode.director.console.clickProjectHint")}</p>
      {projection.lanes.length === 0 ? (
        <p className="mt-2 text-ui-base text-foreground-subtlest">{fmt("zaicode.director.console.noCampaignRecorded")}</p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {projection.lanes.map((lane) => {
            const key = `${lane.autopilotId}:${lane.workspaceKey}`;
            const selected = selectedLaneKey === key;
            return (
              <li
                key={key}
                data-testid="director-live-lane"
                className={`cursor-pointer border p-3 ${selected ? "border-[#a06a20] bg-[#2b2111]" : "border-border bg-background hover:bg-background/70"}`}
                onClick={() => onSelectLane(key)}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="min-w-0 break-words text-ui-lg font-semibold" data-testid="director-lane-project">
                    {lane.projectName}
                  </span>
                  <span className="flex flex-wrap items-center gap-1 text-ui-caption">
                    <span className="border border-[#a06a20] px-1.5 py-0.5 text-[#f0c040]" data-testid="director-live-state">
                      {lane.lifecycleStage ?? lane.state}
                    </span>
                    <span className="border border-border px-1.5 py-0.5">{lane.liveness}</span>
                    <span className="border border-border px-1.5 py-0.5">{disconnected ? fmt("zaicode.director.console.restoredSnapshot") : fmt("zaicode.director.console.live")}</span>
                  </span>
                </div>
                <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-ui-base md:grid-cols-2">
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.currentAction")}</dt>
                    <dd className="break-words">{lane.lifecycleStage ?? lane.state} · {lane.lifecycleDetail ?? directorReasonText(fmt, lane)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.reasonForAction")}</dt>
                    <dd className="break-words">{directorReasonText(fmt, lane)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.nextAction")}</dt>
                    <dd className="break-words">{lane.lifecycleNextAction ?? fmt(lane.nextActionId)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.stateHeldFor")}</dt>
                    <dd>{fmt("zaicode.director.console.heldForValue", { elapsed: formatConsoleElapsed(lane.stateElapsedMs), time: formatConsoleTime(lane.stateSince) })}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.lastProgress")}</dt>
                    <dd>{formatConsoleTime(lane.lastActivityAt ?? lane.heartbeatAt)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.verification")}</dt>
                    <dd className="break-words">{lane.verificationState}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.effectiveModel")}</dt>
                    <dd className="break-words">{lane.model ?? fmt("zaicode.director.console.unknown")}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">{fmt("zaicode.director.console.openFindings")}</dt>
                    <dd>{lane.openFindingsCount}</dd>
                  </div>
                </dl>
                <details
                  className="mt-2 border border-border bg-surface p-2 text-ui-sm"
                  data-testid="director-lane-details"
                  onClick={(event) => event.stopPropagation()}
                >
                  <summary className="cursor-pointer">{fmt("zaicode.director.console.technicalDetailsHashes")}</summary>
                  <div className="mt-1 grid grid-cols-1 gap-1 md:grid-cols-2">
                    <CopyableId label={fmt("zaicode.director.console.campaign")} value={lane.autopilotId} />
                    <CopyableId label={fmt("zaicode.director.console.audit")} value={lane.auditCampaignId} />
                    <CopyableId label={fmt("zaicode.director.console.run")} value={lane.runId} />
                    <CopyableId label={fmt("zaicode.director.console.job")} value={lane.jobId} />
                    <CopyableId label={fmt("zaicode.director.console.session")} value={lane.targetSessionId ?? lane.sessionId} />
                    <CopyableId label={fmt("zaicode.director.console.handoff")} value={lane.latestHandoffId} />
                    <CopyableId label={fmt("zaicode.director.console.workspace")} value={lane.workspaceKey} />
                    <CopyableId label={fmt("zaicode.director.console.path")} value={lane.workspacePath} />
                  </div>
                  <p className="mt-1 break-words text-ui-caption text-foreground-subtlest">
                    {fmt("zaicode.director.console.rawState", { state: lane.state, liveness: lane.liveness, campaignState: lane.autopilotState })}
                    {lane.currentWave ? fmt("zaicode.director.console.waveSuffix", { wave: lane.currentWave }) : ""}
                    {lane.deliveryState ? fmt("zaicode.director.console.deliverySuffix", { state: directorDeliveryText(fmt, lane.deliveryState) }) : ""}
                    {lane.activeToolName ? fmt("zaicode.director.console.toolSuffix", { tool: lane.activeToolName }) : ""}
                  </p>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function DirectorProjectInspector({
  lane,
  campaign,
  onJumpHistory,
  onJumpConversations,
  onJumpHandoffs,
  onTargetInstruction,
}: {
  lane: DirectorLiveLane;
  campaign: ZaicodeAuditAutopilotCampaign | null;
  onJumpHistory: (workspaceKey: string) => void;
  onJumpConversations: (workspaceKey: string) => void;
  onJumpHandoffs?: (workspaceKey: string) => void;
  onTargetInstruction: (workspacePath: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt: DirectorFmt = (id, values) => intl.formatMessage({ id }, values);
  const project = campaign?.projects.find((item) => item.workspaceKey === lane.workspaceKey) ?? null;
  const openFindings = project?.findings.filter((f) => !f.resolved) ?? [];
  return (
    <section className="border border-[#a06a20] bg-surface p-3 text-ui-base" data-testid="director-project-inspector">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-1">
        <span className="text-ui-lg font-semibold text-[#f0c040]">
          {fmt("zaicode.director.console.projectInspector", { project: lane.projectName, stage: lane.lifecycleStage ?? lane.state, liveness: lane.liveness })}
        </span>
        <div className="flex flex-wrap gap-1 text-ui-sm">
          {onJumpHandoffs ? (
            <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={() => onJumpHandoffs(lane.workspaceKey)}>{fmt("zaicode.director.console.handoffs")}</button>
          ) : null}
          <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={() => onJumpHistory(lane.workspaceKey)}>{fmt("zaicode.director.console.history")}</button>
          <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={() => onJumpConversations(lane.workspaceKey)}>{fmt("zaicode.director.console.conversations")}</button>
          <button type="button" className="border border-[#a06a20] bg-[#2b2111] px-2 py-0.5 text-[#f0c040]" onClick={() => onTargetInstruction(lane.workspacePath)}>{fmt("zaicode.director.console.targetInInteract")}</button>
        </div>
      </div>
      <div className="mt-2 grid grid-cols-1 gap-1 md:grid-cols-2">
        <div className="break-words">{fmt("zaicode.director.console.projectField", { project: lane.projectName })}</div>
        <div className="break-words">{fmt("zaicode.director.console.currentGoalField", { goal: lane.currentGoal ?? "—" })}</div>
        <div className="break-words">{fmt("zaicode.director.console.currentActionField", { action: lane.lifecycleDetail ?? directorReasonText(fmt, lane) })}</div>
        <div className="break-words">{fmt("zaicode.director.console.nextActionField", { action: lane.lifecycleNextAction ?? fmt(lane.nextActionId) })}</div>
        <div>{fmt("zaicode.director.console.heldField", { elapsed: formatConsoleElapsed(lane.stateElapsedMs), time: formatConsoleTime(lane.stateSince) })}</div>
        <div>{fmt("zaicode.director.console.lastProgressField", { time: formatConsoleTime(lane.lastActivityAt ?? lane.heartbeatAt) })}</div>
        <div>{fmt("zaicode.director.console.currentWaveField", { wave: lane.currentWave ?? fmt("zaicode.director.console.none") })}</div>
        <div>{fmt("zaicode.director.console.deliveryStateField", { state: lane.deliveryState ? directorDeliveryText(fmt, lane.deliveryState) : "—" })}</div>
        <div className="break-words">{fmt("zaicode.director.console.directorModelField", { model: lane.model ?? fmt("zaicode.director.console.unknown") })}</div>
        <div className="break-words">{fmt("zaicode.director.console.activeToolField", { tool: lane.activeToolName ?? fmt("zaicode.director.console.none"), signal: lane.providerSignal ?? (lane.state === "MODEL_REQUEST_RUNNING" ? "MODEL_OUTPUT_RECENT" : lane.state) })}</div>
        <div className="break-words">{fmt("zaicode.director.console.executorResponseField", { response: lane.executorResponseSummary ?? fmt("zaicode.director.console.noneRecorded") })}</div>
        <div className="break-words">{fmt("zaicode.director.console.verificationStateField", { state: lane.verificationState })}</div>
        {project?.missionMode ? (
          <div>{fmt("zaicode.director.console.missionModeField", { mode: project.missionMode })}</div>
        ) : null}
      </div>
      <details className="mt-2 border border-border bg-background p-2 text-ui-sm" data-testid="director-inspector-details">
        <summary className="cursor-pointer">{fmt("zaicode.director.console.technicalDetailsBinding")}</summary>
        <div className="mt-1 grid grid-cols-1 gap-1 md:grid-cols-2">
          <CopyableId label={fmt("zaicode.director.console.workspace")} value={lane.workspaceKey} />
          <CopyableId label={fmt("zaicode.director.console.path")} value={lane.workspacePath} />
          <CopyableId label={fmt("zaicode.director.console.session")} value={lane.targetSessionId ?? lane.sessionId} />
          <CopyableId label={fmt("zaicode.director.console.handoff")} value={lane.latestHandoffId} />
          <CopyableId label={fmt("zaicode.director.console.run")} value={lane.runId} />
          <CopyableId label={fmt("zaicode.director.console.job")} value={lane.jobId} />
          <CopyableId label={fmt("zaicode.director.console.source")} value={project?.sourceIdentity} />
        </div>
        {project?.bindingReconciliationStatus ? (
          <p className="mt-1 break-words text-ui-caption">
            {fmt("zaicode.director.console.sessionBinding", { status: project.bindingReconciliationStatus.status, reason: project.bindingReconciliationStatus.reason })}
          </p>
        ) : null}
      </details>
      {project?.lastSupervisoryDecision ? (
        <div className="mt-1 border border-[#a06a20]/60 bg-background p-1.5" data-testid="director-supervisory-decision">
          <div className="font-mono text-[11px] text-[#f0c040]">
            {fmt("zaicode.director.console.directorDecision", { action: project.lastSupervisoryDecision.action, model: project.lastSupervisoryDecision.modelIdentity, verdict: project.lastSupervisoryDecision.hostValidated ? fmt("zaicode.director.console.hostValidated") : fmt("zaicode.director.console.hostRefused", { reason: project.lastSupervisoryDecision.hostRejectionReason ?? "policy" }) })}
          </div>
          <p className="mt-0.5 break-words">{project.lastSupervisoryDecision.rationale}</p>
          {project.lastSupervisoryDecision.directive ? (
            <p className="mt-0.5 break-words text-foreground-subtlest">{fmt("zaicode.director.console.directiveField", { directive: project.lastSupervisoryDecision.directive })}</p>
          ) : null}
        </div>
      ) : null}
      <p className="mt-1 break-words text-foreground-subtlest">{fmt("zaicode.director.console.evidenceField", { evidence: directorReasonText(fmt, lane) })}</p>
      {openFindings.length > 0 ? (
        <ul className="mt-1 grid gap-0.5 border-t border-border pt-1">
          {openFindings.slice(0, 6).map((finding) => (
            <li key={finding.id} className="break-words">• {finding.ticket}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function DirectorToolsPanel({
  events,
  loading,
}: {
  events: readonly ZaicodeDirectorStreamEvent[];
  loading: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt: DirectorFmt = (id, values) => intl.formatMessage({ id }, values);
  const toolEvents = events.filter(
    (item) =>
      item.eventType === "TOOL_STARTED" ||
      item.eventType === "TOOL_OUTPUT_AVAILABLE" ||
      item.eventType === "TOOL_COMPLETED" ||
      item.eventType === "TOOL_FAILED",
  );
  return (
    <section className="border border-border bg-surface p-2" data-testid="director-live-tools">
      <h2 className="mb-2 text-ui-sm font-medium">
        {fmt("zaicode.director.console.toolCallsTitle", { count: toolEvents.length })} {loading ? fmt("zaicode.director.console.loadingSuffix") : ""}
      </h2>
      {toolEvents.length === 0 ? (
        <p className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.director.console.noToolCalls")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-ui-xs">
            <thead className="text-foreground-subtlest">
              <tr>
                <th className="pr-2">{fmt("zaicode.director.console.colTime")}</th>
                <th className="pr-2">{fmt("zaicode.director.console.colWorkspace")}</th>
                <th className="pr-2">{fmt("zaicode.director.console.colTool")}</th>
                <th className="pr-2">{fmt("zaicode.director.console.colStatus")}</th>
                <th className="pr-2">{fmt("zaicode.director.console.colJobSession")}</th>
                <th className="pr-2">{fmt("zaicode.director.console.colExitDuration")}</th>
                <th>{fmt("zaicode.director.console.colCommandOutput")}</th>
              </tr>
            </thead>
            <tbody>
              {toolEvents.map((item) => (
                <tr key={item.eventId} className="border-t border-border/50" data-testid="director-tool-row">
                  <td className="py-1 pr-2 align-top whitespace-nowrap">{formatConsoleTime(item.timestamp)}</td>
                  <td className="py-1 pr-2 align-top">{item.workspaceIdentity}</td>
                  <td className="py-1 pr-2 align-top font-mono">{item.toolName ?? fmt("zaicode.director.console.toolFallback")}</td>
                  <td className="py-1 pr-2 align-top">{item.eventType}</td>
                  <td className="py-1 pr-2 align-top font-mono break-all">{item.jobId ?? "—"} / {item.sessionId ?? "—"}</td>
                  <td className="py-1 pr-2 align-top whitespace-nowrap">
                    {item.exitStatus !== null && item.exitStatus !== undefined ? fmt("zaicode.director.console.exitStatus", { status: item.exitStatus }) : "—"}
                    {typeof item.durationMs === "number" ? fmt("zaicode.director.console.durationSuffix", { ms: Math.round(item.durationMs) }) : ""}
                  </td>
                  <td className="py-1 align-top break-words">
                    <div>{item.commandSummary ?? item.summary}</div>
                    {item.outputPreview ? <div className="font-mono text-foreground-subtlest">{item.outputPreview}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function DirectorConversationsPanel({
  items,
  campaigns,
  workspaceFilter,
  onWorkspaceFilterChange,
  lanes,
  onTargetSession,
  loading,
}: {
  items: readonly ZaicodeDirectorConversationItem[];
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
  workspaceFilter: string;
  onWorkspaceFilterChange: (workspaceKey: string) => void;
  lanes: readonly DirectorLiveLane[];
  onTargetSession: (workspacePath: string, sessionId: string) => void;
  loading: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt: DirectorFmt = (id, values) => intl.formatMessage({ id }, values);
  const filtered = workspaceFilter ? items.filter((item) => item.workspaceKey === workspaceFilter) : items;
  const projectChoices = [...new Map(lanes.map((lane) => [lane.workspaceKey, lane.projectName])).entries()];
  const fallbackLifecycle = campaigns
    .flatMap((campaign) => (campaign.directorEvents ?? []).map((event) => ({ campaign, event })))
    .filter((entry) => !workspaceFilter || entry.event.workspaceKey === workspaceFilter)
    .sort((left, right) => right.event.at.localeCompare(left.event.at));

  return (
    <section className="border border-border bg-surface p-2" data-testid="director-live-conversations">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-ui-sm font-medium">{fmt("zaicode.director.console.correlatedTitle", { count: filtered.length })} {loading ? fmt("zaicode.director.console.loadingSuffix") : ""}</h2>
        <select
          className="border border-border bg-background px-1 py-0.5 text-ui-xs"
          value={workspaceFilter}
          onChange={(event) => onWorkspaceFilterChange(event.target.value)}
          data-testid="director-conversations-workspace-filter"
        >
          <option value="">{fmt("zaicode.director.console.allProjects")}</option>
          {projectChoices.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </div>
      {filtered.length > 0 ? (
        <ul className="grid gap-1.5">
          {filtered.map((item) => (
            <li key={item.id} className="border-l-2 border-border bg-background p-2 text-ui-xs" data-testid="director-live-message">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium">
                  {formatConsoleTime(item.at)} · {item.actor} · {item.kind} · {item.workspaceKey}
                  {item.deliveryState ? ` · ${item.deliveryState}` : ""}
                </span>
                {item.sessionAvailable && item.targetSessionId && item.workspacePath ? (
                  <button type="button" className="border border-border px-1.5 py-0.5 text-ui-xs" onClick={() => onTargetSession(item.workspacePath, item.targetSessionId!)}>
                    {fmt("zaicode.director.console.openInInteract")}
                  </button>
                ) : !item.sessionAvailable && item.targetSessionId ? (
                  <span className="border border-border px-1 text-foreground-subtlest">{fmt("zaicode.director.console.sessionUnavailable")}</span>
                ) : null}
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words">{item.body || item.summary}</p>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-foreground-subtlest">
                <span>campaign={item.directorCampaignId}</span>
                {item.auditRunId ? <span>run={item.auditRunId}</span> : null}
                {item.directorFeedbackId ? <span>feedback={item.directorFeedbackId}</span> : null}
                {item.hostCommandId ? <span>cmd={item.hostCommandId}</span> : null}
                {item.targetSessionId ? <span>session={item.targetSessionId}</span> : null}
                {item.executorTurnId ? <span>turn={item.executorTurnId}</span> : null}
                {item.executorResponseId ? <span>resp={item.executorResponseId}</span> : null}
                {item.sourceIdentity ? <span>head={item.sourceIdentity.slice(0, 12)}</span> : null}
                {item.workId ? <span>work={item.workId}</span> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : fallbackLifecycle.length > 0 ? (
        <ul className="grid gap-1">
          {fallbackLifecycle.map(({ campaign, event }) => (
            <li key={event.id} className="border-l-2 border-border pl-2 text-ui-xs" data-testid="director-live-message">
              <span>{event.at} · {event.state} · {event.kind} · {campaign.autopilotId}</span>
              <span className="block break-words text-foreground-subtlest">{fmt("zaicode.director.console.sourceHead", { stage: event.stage ?? fmt("zaicode.director.console.noStage"), head: event.sourceHead })}</span>
              {event.evidence.length > 0 ? <span className="block break-words text-foreground-subtlest">{event.evidence.join(" | ")}</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.director.console.noCorrelated")}</p>
      )}
    </section>
  );
}

export function DirectorAuditsAndEvidencePanels({
  tab,
  campaigns,
  auditCampaigns,
  projection,
  hostIdentityText,
  effectiveLifecycle,
  hostStatus,
  desktopBridgeConnected,
}: {
  tab: "AUDITS" | "EVIDENCE" | "SETTINGS";
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
  auditCampaigns: readonly ZaicodeAuditCampaign[];
  projection: DirectorLiveProjection;
  hostIdentityText: string;
  effectiveLifecycle: string;
  hostStatus: ZaicodeDirectorHostStatusPayload | null;
  desktopBridgeConnected: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt: DirectorFmt = (id, values) => intl.formatMessage({ id }, values);
  if (tab === "AUDITS") {
    return (
      <section className="border border-border bg-surface p-2" data-testid="director-live-audits">
        <h2 className="mb-2 text-ui-sm font-medium">{fmt("zaicode.director.console.quick3Audits", { count: auditCampaigns.length })}</h2>
        {auditCampaigns.length === 0 ? (
          <p className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.director.console.noAuditCampaign")}</p>
        ) : (
          <ul className="grid gap-1.5">
            {auditCampaigns.map((audit) => (
              <li key={audit.campaignId} className="border-l-2 border-border pl-2 text-ui-xs">
                <span className="font-medium">{audit.campaignId} · {audit.status} · {fmt("zaicode.director.console.runLabel", { run: audit.runId ?? fmt("zaicode.director.console.manualRun") })}</span>
                <span className="block break-words text-foreground-subtlest">
                  {fmt("zaicode.director.console.auditLine", { waves: audit.waves.length, model: audit.effectiveModelIdentity ?? audit.modelIdentity ?? fmt("zaicode.director.console.unknown"), job: audit.live?.jobId ?? fmt("zaicode.director.console.none") })}
                  {audit.live?.activeToolName ? fmt("zaicode.director.console.toolInFlight", { tool: audit.live.activeToolName }) : ""}
                  {audit.live?.providerRequestInFlight ? fmt("zaicode.director.console.inferenceInFlight") : ""}
                </span>
                {audit.live?.modelOutputPreview ? (
                  <span className="block break-words font-mono text-foreground-subtlest">{audit.live.modelOutputPreview}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  }
  if (tab === "EVIDENCE") {
    return (
      <section className="border border-border bg-surface p-2" data-testid="director-live-evidence">
        <h2 className="mb-2 text-ui-sm font-medium">{fmt("zaicode.director.console.verifiedEvidence")}</h2>
        {campaigns.length === 0 ? (
          <p className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.director.console.noDirectedCampaign")}</p>
        ) : (
          campaigns.map((campaign) => (
            <div key={campaign.autopilotId} className="mb-2 border border-border bg-background p-2 text-ui-xs">
              <span className="font-medium">{fmt("zaicode.director.console.campaignLine", { id: campaign.autopilotId, state: campaign.state, count: campaign.directorEventsTotal ?? 0 })}</span>
              {campaign.projects.map((project) => (
                <p key={project.workspaceKey} className="break-words text-foreground-subtlest">
                  {project.projectName}: {project.verificationReceipt
                    ? fmt("zaicode.director.console.testsBuildLine", {
                        tests: project.verificationReceipt.testsPassed === true ? fmt("zaicode.director.dashboard.gatePass") : project.verificationReceipt.testsPassed === false ? fmt("zaicode.director.dashboard.gateFail") : fmt("zaicode.director.console.gateUnverifiedLower"),
                        build: project.verificationReceipt.buildMatches === true ? fmt("zaicode.director.dashboard.gateMatch") : fmt("zaicode.director.console.gateUnverifiedLower"),
                      })
                    : fmt("zaicode.director.console.noVerificationReceipt")}
                </p>
              ))}
            </div>
          ))
        )}
      </section>
    );
  }
  const activePolicy = campaigns.find((c) => c.directorConfig)?.directorConfig?.policy ?? {
    kind: "default" as const,
    version: ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION,
  };
  const activePolicyText =
    activePolicy.kind === "custom" ? activePolicy.text : ZAICODE_DIRECTOR_DEFAULT_POLICY_TEXT;
  return (
    <section className="border border-border bg-surface p-2 text-ui-xs" data-testid="director-live-settings">
      <h2 className="mb-2 text-ui-sm font-medium">{fmt("zaicode.director.console.observationSettings")}</h2>
      <p className="text-foreground-subtlest">{fmt("zaicode.director.console.readOnlyNote")}</p>
      <p className="mt-1">{fmt("zaicode.director.console.attachedHost", { host: hostIdentityText })}</p>
      <p className="mt-1">{fmt("zaicode.director.console.lifecycleLine", { lifecycle: effectiveLifecycle, count: hostStatus?.reconnectCount ?? 0 })}</p>
      <p className="mt-1">{fmt("zaicode.director.console.modelsObserved", { models: projection.modelIds.join(", ") || fmt("zaicode.director.console.unknown") })}</p>
      <p className="mt-1">{fmt("zaicode.director.console.hostRoute", { statue: desktopBridgeConnected ? fmt("zaicode.director.console.connected") : fmt("zaicode.director.console.unavailable") })}</p>
      <p className="mt-1 font-mono">{fmt("zaicode.director.console.effectivePolicyLine", { kind: activePolicy.kind, version: activePolicy.version })}</p>
      <details className="mt-2 border border-border bg-background p-2">
        <summary className="cursor-pointer font-medium">{fmt("zaicode.director.console.showPolicyContract")}</summary>
        <pre className="mt-2 whitespace-pre-wrap break-words text-ui-sm leading-relaxed">{`${ZAICODE_DIRECTOR_SAFETY_CONTRACT}\n\n${activePolicyText}`}</pre>
      </details>
    </section>
  );
}

export function DirectorLiveEventFeed({
  streamEvents,
  campaigns,
}: {
  streamEvents: readonly ZaicodeDirectorStreamEvent[];
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
}) {
  const { intl } = useZCodeIntl();
  const fmt: DirectorFmt = (id, values) => intl.formatMessage({ id }, values);
  if (streamEvents.length > 0) {
    return (
      <ul className="grid gap-1" data-testid="director-live-events">
        {streamEvents.slice(0, 30).map((item) => (
          <li key={item.eventId} className="border-l-2 border-border pl-2 text-ui-xs">
            <span className="break-words">{item.timestamp} · {item.workspaceIdentity} · {item.eventType}{item.toolName ? ` (${item.toolName})` : ""}</span>
            <span className="block break-words text-foreground-subtlest">{item.summary}{item.modelIdentity ? ` · ${item.modelIdentity}` : ""}</span>
          </li>
        ))}
      </ul>
    );
  }
  const events = campaigns
    .flatMap((campaign) => (campaign.directorEvents ?? []).map((event) => ({ campaign, event })))
    .sort((left, right) => right.event.at.localeCompare(left.event.at));
  if (events.length === 0) return <p className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.director.console.noDurableEvents")}</p>;
  return (
    <ul className="grid gap-1" data-testid="director-live-events">
      {events.slice(0, 30).map(({ campaign, event }) => (
        <li key={event.id} className="border-l-2 border-border pl-2 text-ui-xs">
          <span className="break-words">{event.at} · {campaign.autopilotId} · {event.kind} · {event.state}</span>
          <span className="block break-words text-foreground-subtlest">{fmt("zaicode.director.console.eventUnknownStage", { stage: event.stage ?? fmt("zaicode.director.console.noStage"), model: event.modelIdentity ?? fmt("zaicode.director.console.modelUnknown") })}</span>
        </li>
      ))}
    </ul>
  );
}
