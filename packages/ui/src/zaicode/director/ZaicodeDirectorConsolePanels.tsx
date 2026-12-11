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

export function formatConsoleTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleTimeString();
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
        {copied ? "copied" : "copy"}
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
  const occupancy = [
    `${projection.openIterations} open iterations`,
    `${projection.activeWorkerJobs} worker jobs`,
    `${projection.activeModelRequests} model requests`,
    `${projection.waitingAudits} waiting audits`,
    `${projection.waitingExecutors} waiting executors`,
    `${projection.unconfirmed} unconfirmed`,
  ].join(" · ");
  const limitText = projection.concurrencyMixed
    ? "mixed"
    : projection.concurrencyLimit === null
      ? "∞"
      : String(projection.concurrencyLimit);
  const admission = [
    `mode ${projection.concurrencyMode ?? "none"}`,
    `effective limit ${limitText}`,
    `${projection.enabledProjectCount} enabled projects`,
    `${projection.eligibleQueued} eligible queued`,
    `${projection.providerBlocked} provider-blocked`,
    ...(projection.adaptiveUnmeasured ? ["adaptive: no local resource telemetry yet, currently unlimited"] : []),
  ].join(" · ");
  return (
    <section className="border border-border bg-surface p-3" data-testid="director-live-lanes">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-ui-lg font-semibold">LIVE LANES</h2>
        <span className="text-ui-sm text-foreground-subtlest" data-testid="director-live-occupancy">
          {projection.lanes.length} supervised projects · {occupancy} · {disconnected ? "RESTORED SNAPSHOT" : "LIVE"}
        </span>
      </div>
      <p className="mt-1 text-ui-sm text-foreground-subtlest" data-testid="director-admission-evidence">
        Admission: {admission}
      </p>
      <p className="mt-1 text-ui-sm text-foreground-subtlest">Click a project to inspect its verified evidence and history.</p>
      {projection.lanes.length === 0 ? (
        <p className="mt-2 text-ui-base text-foreground-subtlest">No Director campaign is recorded.</p>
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
                    <span className="border border-border px-1.5 py-0.5">{disconnected ? "RESTORED SNAPSHOT" : "LIVE"}</span>
                  </span>
                </div>
                <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-ui-base md:grid-cols-2">
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">Current action</dt>
                    <dd className="break-words">{lane.lifecycleStage ?? lane.state} · {lane.lifecycleDetail ?? lane.reason}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">Reason for action</dt>
                    <dd className="break-words">{lane.reason}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">Next action</dt>
                    <dd className="break-words">{lane.lifecycleNextAction ?? lane.nextAction}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">State held for</dt>
                    <dd>{formatConsoleElapsed(lane.stateElapsedMs)} (since {formatConsoleTime(lane.stateSince)})</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">Last meaningful progress</dt>
                    <dd>{formatConsoleTime(lane.lastActivityAt ?? lane.heartbeatAt)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">Verification</dt>
                    <dd className="break-words">{lane.verificationState}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">Effective model</dt>
                    <dd className="break-words">{lane.model ?? "unknown"}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-ui-caption text-foreground-subtlest">Open findings</dt>
                    <dd>{lane.openFindingsCount}</dd>
                  </div>
                </dl>
                <details
                  className="mt-2 border border-border bg-surface p-2 text-ui-sm"
                  data-testid="director-lane-details"
                  onClick={(event) => event.stopPropagation()}
                >
                  <summary className="cursor-pointer">Technical details (IDs, hashes, raw state)</summary>
                  <div className="mt-1 grid grid-cols-1 gap-1 md:grid-cols-2">
                    <CopyableId label="campaign" value={lane.autopilotId} />
                    <CopyableId label="audit" value={lane.auditCampaignId} />
                    <CopyableId label="run" value={lane.runId} />
                    <CopyableId label="job" value={lane.jobId} />
                    <CopyableId label="session" value={lane.targetSessionId ?? lane.sessionId} />
                    <CopyableId label="handoff" value={lane.latestHandoffId} />
                    <CopyableId label="workspace" value={lane.workspaceKey} />
                    <CopyableId label="path" value={lane.workspacePath} />
                  </div>
                  <p className="mt-1 break-words text-ui-caption text-foreground-subtlest">
                    raw state: {lane.state} · liveness: {lane.liveness} · campaign state: {lane.autopilotState}
                    {lane.currentWave ? ` · wave: ${lane.currentWave}` : ""}
                    {lane.deliveryState ? ` · delivery: ${lane.deliveryState}` : ""}
                    {lane.activeToolName ? ` · tool: ${lane.activeToolName}` : ""}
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
  const project = campaign?.projects.find((item) => item.workspaceKey === lane.workspaceKey) ?? null;
  const openFindings = project?.findings.filter((f) => !f.resolved) ?? [];
  return (
    <section className="border border-[#a06a20] bg-surface p-3 text-ui-base" data-testid="director-project-inspector">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-1">
        <span className="text-ui-lg font-semibold text-[#f0c040]">
          PROJECT INSPECTOR · {lane.projectName} ({lane.lifecycleStage ?? lane.state} · {lane.liveness})
        </span>
        <div className="flex flex-wrap gap-1 text-ui-sm">
          {onJumpHandoffs ? (
            <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={() => onJumpHandoffs(lane.workspaceKey)}>Handoffs</button>
          ) : null}
          <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={() => onJumpHistory(lane.workspaceKey)}>History</button>
          <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={() => onJumpConversations(lane.workspaceKey)}>Conversations</button>
          <button type="button" className="border border-[#a06a20] bg-[#2b2111] px-2 py-0.5 text-[#f0c040]" onClick={() => onTargetInstruction(lane.workspacePath)}>Target in Interact</button>
        </div>
      </div>
      <div className="mt-2 grid grid-cols-1 gap-1 md:grid-cols-2">
        <div className="break-words">Project: {lane.projectName}</div>
        <div className="break-words">Current goal: {lane.currentGoal ?? "—"}</div>
        <div className="break-words">Current action: {lane.lifecycleDetail ?? lane.reason}</div>
        <div className="break-words">Next action: {lane.lifecycleNextAction ?? lane.nextAction}</div>
        <div>State held for: {formatConsoleElapsed(lane.stateElapsedMs)} (since {formatConsoleTime(lane.stateSince)})</div>
        <div>Last meaningful progress: {formatConsoleTime(lane.lastActivityAt ?? lane.heartbeatAt)}</div>
        <div>Current audit wave: {lane.currentWave ?? "none"}</div>
        <div>Delivery state: {lane.deliveryState ?? "—"}</div>
        <div className="break-words">Director model: {lane.model ?? "unknown"}</div>
        <div className="break-words">Active tool: {lane.activeToolName ?? "none"} · Provider signal: {lane.providerSignal ?? (lane.state === "MODEL_REQUEST_RUNNING" ? "MODEL_OUTPUT_RECENT" : lane.state)}</div>
        <div className="break-words">Executor response: {lane.executorResponseSummary ?? "none recorded"}</div>
        <div className="break-words">Verification state: {lane.verificationState}</div>
        {project?.missionMode ? (
          <div>Mission mode: {project.missionMode}</div>
        ) : null}
      </div>
      <details className="mt-2 border border-border bg-background p-2 text-ui-sm" data-testid="director-inspector-details">
        <summary className="cursor-pointer">Technical details (IDs, source identity, binding)</summary>
        <div className="mt-1 grid grid-cols-1 gap-1 md:grid-cols-2">
          <CopyableId label="workspace" value={lane.workspaceKey} />
          <CopyableId label="path" value={lane.workspacePath} />
          <CopyableId label="session" value={lane.targetSessionId ?? lane.sessionId} />
          <CopyableId label="handoff" value={lane.latestHandoffId} />
          <CopyableId label="run" value={lane.runId} />
          <CopyableId label="job" value={lane.jobId} />
          <CopyableId label="source" value={project?.sourceIdentity} />
        </div>
        {project?.bindingReconciliationStatus ? (
          <p className="mt-1 break-words text-ui-caption">
            Session binding: {project.bindingReconciliationStatus.status} ({project.bindingReconciliationStatus.reason})
          </p>
        ) : null}
      </details>
      {project?.lastSupervisoryDecision ? (
        <div className="mt-1 border border-[#a06a20]/60 bg-background p-1.5" data-testid="director-supervisory-decision">
          <div className="font-mono text-[11px] text-[#f0c040]">
            DIRECTOR DECISION · {project.lastSupervisoryDecision.action} · model={project.lastSupervisoryDecision.modelIdentity} · {project.lastSupervisoryDecision.hostValidated ? "HOST_VALIDATED" : `HOST_REFUSED (${project.lastSupervisoryDecision.hostRejectionReason ?? "policy"})`}
          </div>
          <p className="mt-0.5 break-words">{project.lastSupervisoryDecision.rationale}</p>
          {project.lastSupervisoryDecision.directive ? (
            <p className="mt-0.5 break-words text-foreground-subtlest">Directive: {project.lastSupervisoryDecision.directive}</p>
          ) : null}
        </div>
      ) : null}
      <p className="mt-1 break-words text-foreground-subtlest">Evidence: {lane.reason}</p>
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
        TOOL CALLS · {toolEvents.length} recorded {loading ? "(loading…)" : ""}
      </h2>
      {toolEvents.length === 0 ? (
        <p className="text-ui-xs text-foreground-subtlest">No structured tool calls observed in active Host sessions yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-ui-xs">
            <thead className="text-foreground-subtlest">
              <tr>
                <th className="pr-2">Time</th>
                <th className="pr-2">Workspace</th>
                <th className="pr-2">Tool</th>
                <th className="pr-2">Status</th>
                <th className="pr-2">Job / Session</th>
                <th className="pr-2">Exit / Duration</th>
                <th>Command / Redacted Output</th>
              </tr>
            </thead>
            <tbody>
              {toolEvents.map((item) => (
                <tr key={item.eventId} className="border-t border-border/50" data-testid="director-tool-row">
                  <td className="py-1 pr-2 align-top whitespace-nowrap">{formatConsoleTime(item.timestamp)}</td>
                  <td className="py-1 pr-2 align-top">{item.workspaceIdentity}</td>
                  <td className="py-1 pr-2 align-top font-mono">{item.toolName ?? "tool"}</td>
                  <td className="py-1 pr-2 align-top">{item.eventType}</td>
                  <td className="py-1 pr-2 align-top font-mono break-all">{item.jobId ?? "—"} / {item.sessionId ?? "—"}</td>
                  <td className="py-1 pr-2 align-top whitespace-nowrap">
                    {item.exitStatus !== null && item.exitStatus !== undefined ? `exit ${item.exitStatus}` : "—"}
                    {typeof item.durationMs === "number" ? ` · ${Math.round(item.durationMs)}ms` : ""}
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
  const filtered = workspaceFilter ? items.filter((item) => item.workspaceKey === workspaceFilter) : items;
  const projectChoices = [...new Map(lanes.map((lane) => [lane.workspaceKey, lane.projectName])).entries()];
  const fallbackLifecycle = campaigns
    .flatMap((campaign) => (campaign.directorEvents ?? []).map((event) => ({ campaign, event })))
    .filter((entry) => !workspaceFilter || entry.event.workspaceKey === workspaceFilter)
    .sort((left, right) => right.event.at.localeCompare(left.event.at));

  return (
    <section className="border border-border bg-surface p-2" data-testid="director-live-conversations">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-ui-sm font-medium">CORRELATED CONVERSATIONS · {filtered.length} {loading ? "(loading…)" : ""}</h2>
        <select
          className="border border-border bg-background px-1 py-0.5 text-ui-xs"
          value={workspaceFilter}
          onChange={(event) => onWorkspaceFilterChange(event.target.value)}
          data-testid="director-conversations-workspace-filter"
        >
          <option value="">All projects</option>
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
                    Open in Interact
                  </button>
                ) : !item.sessionAvailable && item.targetSessionId ? (
                  <span className="border border-border px-1 text-foreground-subtlest">SESSION_UNAVAILABLE</span>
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
              <span className="block break-words text-foreground-subtlest">{event.stage ?? "no stage"} · source {event.sourceHead}</span>
              {event.evidence.length > 0 ? <span className="block break-words text-foreground-subtlest">{event.evidence.join(" | ")}</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-ui-xs text-foreground-subtlest">No correlated Director/Executor messages recorded yet.</p>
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
  if (tab === "AUDITS") {
    return (
      <section className="border border-border bg-surface p-2" data-testid="director-live-audits">
        <h2 className="mb-2 text-ui-sm font-medium">QUICK3 AUDITS · {auditCampaigns.length}</h2>
        {auditCampaigns.length === 0 ? (
          <p className="text-ui-xs text-foreground-subtlest">No audit campaign in the current Host snapshot.</p>
        ) : (
          <ul className="grid gap-1.5">
            {auditCampaigns.map((audit) => (
              <li key={audit.campaignId} className="border-l-2 border-border pl-2 text-ui-xs">
                <span className="font-medium">{audit.campaignId} · {audit.status} · run {audit.runId ?? "manual"}</span>
                <span className="block break-words text-foreground-subtlest">
                  {audit.waves.length} wave(s) · model {audit.effectiveModelIdentity ?? audit.modelIdentity ?? "unknown"} · job {audit.live?.jobId ?? "none"}
                  {audit.live?.activeToolName ? ` · tool ${audit.live.activeToolName}` : ""}
                  {audit.live?.providerRequestInFlight ? " · inference in flight" : ""}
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
        <h2 className="mb-2 text-ui-sm font-medium">VERIFIED EVIDENCE</h2>
        {campaigns.length === 0 ? (
          <p className="text-ui-xs text-foreground-subtlest">No Directed campaign recorded.</p>
        ) : (
          campaigns.map((campaign) => (
            <div key={campaign.autopilotId} className="mb-2 border border-border bg-background p-2 text-ui-xs">
              <span className="font-medium">{campaign.autopilotId} · {campaign.state} · {campaign.directorEventsTotal ?? 0} durable events</span>
              {campaign.projects.map((project) => (
                <p key={project.workspaceKey} className="break-words text-foreground-subtlest">
                  {project.projectName}: {project.verificationReceipt
                    ? `tests ${project.verificationReceipt.testsPassed === true ? "PASS" : project.verificationReceipt.testsPassed === false ? "FAIL" : "unverified"}, build ${project.verificationReceipt.buildMatches === true ? "MATCH" : "unverified"}`
                    : "no verification receipt recorded"}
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
      <h2 className="mb-2 text-ui-sm font-medium">OBSERVATION SETTINGS, EFFECTIVE POLICY & HOST IDENTITY</h2>
      <p className="text-foreground-subtlest">Read-only by default. Pause, resume, stop, and campaign policy changes remain in the Host-authoritative workspace Director page.</p>
      <p className="mt-1">Attached Host: {hostIdentityText}</p>
      <p className="mt-1">Lifecycle: {effectiveLifecycle} (reconnects: {hostStatus?.reconnectCount ?? 0})</p>
      <p className="mt-1">Models observed: {projection.modelIds.join(", ") || "unknown"}</p>
      <p className="mt-1">Host command route: {desktopBridgeConnected ? "connected" : "unavailable"}</p>
      <p className="mt-1 font-mono">Effective Policy: {activePolicy.kind} · v{activePolicy.version}</p>
      <details className="mt-2 border border-border bg-background p-2">
        <summary className="cursor-pointer font-medium">Show Effective Director Policy & Immutable Safety Contract</summary>
        <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[11px]">{`${ZAICODE_DIRECTOR_SAFETY_CONTRACT}\n\n${activePolicyText}`}</pre>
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
  if (events.length === 0) return <p className="text-ui-xs text-foreground-subtlest">No durable Director events recorded.</p>;
  return (
    <ul className="grid gap-1" data-testid="director-live-events">
      {events.slice(0, 30).map(({ campaign, event }) => (
        <li key={event.id} className="border-l-2 border-border pl-2 text-ui-xs">
          <span className="break-words">{event.at} · {campaign.autopilotId} · {event.kind} · {event.state}</span>
          <span className="block break-words text-foreground-subtlest">{event.stage ?? "no stage"} · {event.modelIdentity ?? "model unknown"}</span>
        </li>
      ))}
    </ul>
  );
}
