/**
 * T-619 / SAIHANDOFF-25 §12: Full persisted SAIHANDOFF artifact history panel.
 *
 * Lets the operator inspect any historical or current SAIHANDOFF regardless of
 * conversation length, copy the complete untruncated markdown in one click,
 * jump to the executor session, inspect verified A3 wave/combined reports, or
 * inspect the linked re-audit outcome.
 */

import { useState } from "react";
import type { ZaicodeDirectorHandoffArtifact } from "@zcode/shared";
import { formatConsoleTime } from "./ZaicodeDirectorConsolePanels.js";

export function DirectorHandoffsPanel({
  handoffs,
  loading,
  workspaceFilter,
  onWorkspaceFilterChange,
  projectChoices,
  onOpenExecutorSession,
  onLoadA3Reports,
  onJumpReaudit,
}: {
  handoffs: readonly ZaicodeDirectorHandoffArtifact[];
  loading: boolean;
  workspaceFilter: string;
  onWorkspaceFilterChange: (workspaceKey: string) => void;
  projectChoices: readonly [string, string][];
  onOpenExecutorSession: (workspacePath: string, sessionId: string) => void;
  onLoadA3Reports: (
    auditCampaignId: string,
  ) => Promise<{ combined: string | null; waves: Record<string, string> } | null>;
  onJumpReaudit: (workspaceKey: string) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [reportView, setReportView] = useState<{
    handoffId: string;
    auditCampaignId: string;
    loading: boolean;
    error: string | null;
    combined: string | null;
    waves: Record<string, string>;
  } | null>(null);

  const filtered = workspaceFilter
    ? handoffs.filter((item) => item.workspaceKey === workspaceFilter)
    : handoffs;

  const copyHandoff = async (item: ZaicodeDirectorHandoffArtifact) => {
    try {
      await navigator.clipboard?.writeText(item.markdown);
      setCopiedId(item.handoffId);
      setTimeout(() => setCopiedId((cur) => (cur === item.handoffId ? null : cur)), 2000);
    } catch {
      // Fallback: open full text so operator can select/copy directly.
      setExpandedId(item.handoffId);
    }
  };

  const openA3Reports = async (item: ZaicodeDirectorHandoffArtifact) => {
    if (reportView?.handoffId === item.handoffId && !reportView.loading) {
      setReportView(null);
      return;
    }
    setReportView({
      handoffId: item.handoffId,
      auditCampaignId: item.auditCampaignId,
      loading: true,
      error: null,
      combined: null,
      waves: {},
    });
    try {
      const data = await onLoadA3Reports(item.auditCampaignId);
      setReportView({
        handoffId: item.handoffId,
        auditCampaignId: item.auditCampaignId,
        loading: false,
        error: data ? null : "No verified A3 artifacts available on disk for this campaign.",
        combined: data?.combined ?? null,
        waves: data?.waves ?? {},
      });
    } catch (caught) {
      setReportView({
        handoffId: item.handoffId,
        auditCampaignId: item.auditCampaignId,
        loading: false,
        error: caught instanceof Error ? caught.message : String(caught),
        combined: null,
        waves: {},
      });
    }
  };

  return (
    <section className="border border-border bg-surface p-2" data-testid="director-live-handoffs">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-ui-sm font-medium">
          SAIHANDOFF ARTIFACTS · {filtered.length} persisted {loading ? "(loading…)" : ""}
        </h2>
        <select
          className="border border-border bg-background px-1 py-0.5 text-ui-xs"
          value={workspaceFilter}
          onChange={(event) => onWorkspaceFilterChange(event.target.value)}
          data-testid="director-handoffs-workspace-filter"
        >
          <option value="">All projects</option>
          {projectChoices.map(([key, name]) => (
            <option key={key} value={key}>{name}</option>
          ))}
        </select>
      </div>

      {filtered.length === 0 ? (
        <p className="text-ui-xs text-foreground-subtlest">
          No persisted SAIHANDOFF artifacts recorded yet. When an A3/Quick3 audit finds verified defects, the complete SAIHANDOFF is stored here.
        </p>
      ) : (
        <ul className="grid gap-2">
          {filtered.map((item) => {
            const isOpen = expandedId === item.handoffId;
            const isReportOpen = reportView?.handoffId === item.handoffId;
            const severities = item.findings.map((f) => `${f.severity}:${f.ticket}`).join(", ");
            return (
              <li
                key={item.handoffId}
                className="border border-border bg-background p-2 text-ui-xs"
                data-testid="director-handoff-card"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-1">
                  <span className="font-medium text-[#f0c040]">
                    SAIHANDOFF #{item.sequenceNumber} · {item.projectName}
                  </span>
                  <span className="font-mono text-[11px] text-foreground-subtlest">
                    {formatConsoleTime(item.createdAt)} · {item.lifecycleStage}
                  </span>
                </div>

                <div className="mt-1.5 grid grid-cols-1 gap-0.5 md:grid-cols-2">
                  <div className="break-all">Project: {item.projectName} ({item.workspaceKey})</div>
                  <div className="break-all">Source: {item.sourceIdentity}{item.sourceDriftDetected ? " (DRIFT)" : ""}</div>
                  <div>Director model: {item.modelIdentity}</div>
                  <div className="font-mono">Policy: v{item.policyVersion} ({item.policyFingerprint?.slice(0, 12) ?? "—"})</div>
                  <div className="break-words">Findings ({item.findings.length}): {severities || "none"}</div>
                  <div>Delivery: {item.deliveryState}{item.hostCommandId ? ` · cmd=${item.hostCommandId.slice(0, 12)}` : ""}</div>
                  <div className="break-words">
                    Executor response: {item.executorResponseId ? `${item.executorResponseId} — ${item.executorResponseSummary ?? "recorded"}` : "awaiting correlated reply"}
                  </div>
                  <div>
                    Re-audit: {item.reauditOutcome ?? (item.reauditCampaignId ? `running (${item.reauditCampaignId})` : "pending")}
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap gap-1">
                  <button
                    type="button"
                    className="border border-[#a06a20] bg-[#2b2111] px-2 py-0.5 text-ui-xs text-[#f0c040]"
                    onClick={() => setExpandedId(isOpen ? null : item.handoffId)}
                    data-testid="director-handoff-open"
                  >
                    {isOpen ? "Hide full SAIHANDOFF" : "Open full SAIHANDOFF"}
                  </button>
                  <button
                    type="button"
                    className="border border-border bg-surface px-2 py-0.5 text-ui-xs"
                    onClick={() => void copyHandoff(item)}
                    data-testid="director-handoff-copy"
                  >
                    {copiedId === item.handoffId ? "Copied SAIHANDOFF" : "Copy SAIHANDOFF"}
                  </button>
                  <button
                    type="button"
                    className="border border-border bg-surface px-2 py-0.5 text-ui-xs"
                    disabled={!item.targetSessionId}
                    onClick={() => item.targetSessionId && onOpenExecutorSession(item.workspacePath, item.targetSessionId)}
                    data-testid="director-handoff-open-session"
                  >
                    Open executor session
                  </button>
                  <button
                    type="button"
                    className="border border-border bg-surface px-2 py-0.5 text-ui-xs"
                    onClick={() => void openA3Reports(item)}
                    data-testid="director-handoff-open-a3"
                  >
                    {isReportOpen ? "Hide A3 reports" : "Open A3 reports"}
                  </button>
                  <button
                    type="button"
                    className="border border-border bg-surface px-2 py-0.5 text-ui-xs"
                    disabled={!item.reauditCampaignId}
                    onClick={() => onJumpReaudit(item.workspaceKey)}
                    data-testid="director-handoff-open-reaudit"
                  >
                    Open re-audit
                  </button>
                </div>

                {isOpen ? (
                  <pre
                    className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words border border-border bg-surface p-2 font-mono text-[11px]"
                    data-testid="director-handoff-markdown"
                  >
                    {item.markdown}
                  </pre>
                ) : null}

                {isReportOpen && reportView ? (
                  <div className="mt-2 border border-border bg-surface p-2" data-testid="director-handoff-a3-reports">
                    <div className="mb-1 font-medium text-[#f0c040]">
                      A3 REPORTS · {reportView.auditCampaignId}
                    </div>
                    {reportView.loading ? <p>Loading verified A3 artifacts…</p> : null}
                    {reportView.error ? <p className="text-destructive">{reportView.error}</p> : null}
                    {reportView.combined ? (
                      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">
                        {reportView.combined}
                      </pre>
                    ) : Object.keys(reportView.waves).length > 0 ? (
                      <div className="grid gap-2">
                        {Object.entries(reportView.waves).map(([waveId, body]) => (
                          <div key={waveId}>
                            <div className="font-mono font-medium">Wave: {waveId}</div>
                            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">
                              {body}
                            </pre>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
