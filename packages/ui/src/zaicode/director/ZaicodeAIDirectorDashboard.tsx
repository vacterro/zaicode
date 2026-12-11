import { useState } from "react";
import type { ZaicodeAuditAutopilotCampaign, ZaicodeAuditCampaign } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { aiDirectorStrings } from "../../i18n/aiDirectorStrings.js";
import { zaicodeAuditAutopilotIsLive } from "../zaicodeAuditAutopilotView.js";
import type { CampaignAction } from "./directorConfig.js";

const EVENT_LIMIT = 20;
type DirectorStrings = ReturnType<typeof aiDirectorStrings>;

interface DirectorDashboardProps {
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
  activeCampaigns: readonly ZaicodeAuditAutopilotCampaign[];
  latestCampaign: ZaicodeAuditAutopilotCampaign | null;
  auditById: ReadonlyMap<string, ZaicodeAuditCampaign>;
  busy: string | null;
  lastRefreshedAt: string | null;
  strings: DirectorStrings;
  onControl: (campaign: ZaicodeAuditAutopilotCampaign, action: CampaignAction) => void;
  onArchiveFinished?: () => void;
}

function formatBudgetLine(campaign: ZaicodeAuditAutopilotCampaign, strings: DirectorStrings): string {
  const budget = campaign.directorBudget;
  if (!budget) return strings.unknownCost;
  const reserved = budget.modelDispatchesReserved ?? 0;
  const completed = budget.modelDispatchesCompleted ?? budget.modelCallsUsed;
  const iterations = budget.auditIterationsOpened ?? campaign.projects.reduce((sum, p) => sum + p.iterations.length, 0);
  const ceiling = campaign.directorConfig?.budgets.costCeiling ?? null;
  const costText = budget.costKnown && (budget.costActual ?? budget.cost) !== null
    ? `$${Number(budget.costActual ?? budget.cost).toFixed(4)}${ceiling !== null ? ` / $${ceiling}` : ""}`
    : ceiling !== null
      ? `${strings.unknownCost} (ceiling $${ceiling} pending telemetry)`
      : strings.unknownCost;
  const tokensText = budget.tokensUsed !== null && budget.tokensUsed !== undefined ? `${budget.tokensUsed} tok` : "tokens unknown";
  const limitLabel = budget.unlimitedModelCalls ? "∞" : String(budget.modelCallLimit);
  return `${strings.budget}: ${budget.modelCallsUsed}/${limitLabel} calls (${completed} done, ${reserved} reserved) · ${iterations} iter · ${tokensText} · ${costText}`;
}

export function ZaicodeAIDirectorDashboard({
  campaigns,
  activeCampaigns,
  latestCampaign,
  auditById,
  busy,
  lastRefreshedAt,
  strings,
  onControl,
  onArchiveFinished,
}: DirectorDashboardProps) {
  const [hideFinished, setHideFinished] = useState(false);
  const [hideHistory, setHideHistory] = useState(false);

  const finishedCount = campaigns.filter((campaign) => !zaicodeAuditAutopilotIsLive(campaign)).length;
  const visibleCampaigns = hideFinished
    ? campaigns.filter(zaicodeAuditAutopilotIsLive)
    : campaigns;

  const timeline = visibleCampaigns
    .flatMap((campaign) => campaign.projects.flatMap((project) => project.iterations.map((iteration) => ({ campaign, project, iteration }))))
    .sort((left, right) => right.iteration.startedAt.localeCompare(left.iteration.startedAt))
    .slice(0, EVENT_LIMIT);

  return (
    <>
      <section className="min-w-0 overflow-hidden border border-border bg-surface p-3" data-testid="ai-director-dashboard">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-ui-lg font-semibold">{strings.dashboard}</h2>
          <span className="text-ui-sm">{lastRefreshedAt ? new Date(lastRefreshedAt).toLocaleTimeString() : "—"}</span>
        </div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-ui-base">
            {activeCampaigns.length} active campaigns · {timeline.length} persisted iterations
            {finishedCount > 0 && hideFinished ? ` (${finishedCount} finished hidden)` : ""}
          </p>
          <div className="flex flex-wrap gap-1">
            {finishedCount > 0 ? (
              <Button
                className="rounded-none"
                size="sm"
                variant="secondary"
                onClick={() => setHideFinished((current) => !current)}
                data-testid="ai-director-toggle-finished"
              >
                {hideFinished ? strings.showFinished : strings.hideFinished}
              </Button>
            ) : null}
            {timeline.length > 0 ? (
              <Button
                className="rounded-none"
                size="sm"
                variant="secondary"
                onClick={() => setHideHistory((current) => !current)}
                data-testid="ai-director-toggle-history"
              >
                {hideHistory ? strings.showHistory : strings.hideHistory}
              </Button>
            ) : null}
            {finishedCount > 0 && onArchiveFinished ? (
              <Button
                className="rounded-none"
                size="sm"
                variant="secondary"
                disabled={busy !== null}
                onClick={onArchiveFinished}
                data-testid="ai-director-archive-finished"
              >
                {strings.clearFinished}
              </Button>
            ) : null}
          </div>
        </div>
        {visibleCampaigns.length === 0 ? <p className="text-ui-base">{strings.noCampaigns}</p> : (
          <ul className="grid min-w-0 gap-2">
            {visibleCampaigns.slice(0, 8).map((campaign) => {
              const live = zaicodeAuditAutopilotIsLive(campaign);
              return (
                <li key={campaign.autopilotId} className="min-w-0 overflow-hidden border border-border bg-background p-2" data-testid="ai-director-campaign">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 break-words text-ui-base font-semibold">{campaign.projects.map((project) => project.projectName).join(", ")}</span>
                    <span className="shrink-0 text-ui-sm">{campaign.state}</span>
                  </div>
                  <p className="mt-1 break-words text-ui-sm text-foreground-subtlest">
                    {campaign.mode === "BOUNDED" ? `${strings.bounded}: ${campaign.maxIterations}` : strings.untilClean}
                    {campaign.directorConfig?.modelId ? ` · ${campaign.directorConfig.modelId}` : ""}
                    {campaign.directorEventsTotal !== undefined ? ` · ${campaign.directorEventsTotal} events` : ""}
                  </p>
                  <p className="mt-1 break-words text-ui-xs text-foreground-subtlest" data-testid="ai-director-budget">
                    {formatBudgetLine(campaign, strings)}
                  </p>
                  {campaign.stop?.reason || campaign.directorStopReason ? (
                    <p className="mt-1 break-words text-ui-sm" data-testid="ai-director-stop-reason">
                      {strings.stopReason}: {campaign.stop?.reason ?? campaign.directorStopReason}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-1">
                    {live && campaign.state !== "PAUSED" ? <Button className="rounded-none" size="sm" variant="secondary" onClick={() => onControl(campaign, "pause")} disabled={busy !== null} data-testid="ai-director-pause">{strings.pause}</Button> : null}
                    {campaign.state === "PAUSED" ? <Button className="rounded-none" size="sm" onClick={() => onControl(campaign, "resume")} disabled={busy !== null} data-testid="ai-director-resume">{strings.resume}</Button> : null}
                    {live || campaign.state === "BLOCKED" || campaign.state === "NO_PROGRESS" ? <Button className="rounded-none" size="sm" variant="secondary" onClick={() => onControl(campaign, "stop")} disabled={busy !== null} data-testid="ai-director-stop">{strings.stop}</Button> : null}
                    {!live ? <Button className="rounded-none" size="sm" variant="secondary" onClick={() => onControl(campaign, "archive")} disabled={busy !== null} data-testid="ai-director-archive">{strings.archiveCampaign}</Button> : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {!hideHistory ? (
          timeline.length > 0 ? (
            <ol className="mt-2 grid min-w-0 gap-1" aria-label={strings.campaigns}>
              {timeline.map(({ campaign, project, iteration }) => {
                const audit = auditById.get(iteration.campaignId);
                const model = audit?.effectiveModelIdentity ?? audit?.modelIdentity ?? campaign.directorConfig?.modelPolicy.projectModelIds[project.workspaceKey] ?? campaign.directorConfig?.modelId ?? "unknown";
                const fingerprint = audit?.directorPrompt?.binding.fingerprint ?? "not recorded";
                return (
                  <li key={`${campaign.autopilotId}:${project.workspaceKey}:${iteration.iteration}`} className="min-w-0 overflow-hidden border-l-2 border-border pl-2 text-ui-sm" data-testid="ai-director-event">
                    <span className="block break-words">{project.projectName} · {strings.iteration} {iteration.iteration} · {iteration.outcome} ({iteration.findingIds.length} findings)</span>
                    <details className="mt-0.5"><summary className="cursor-pointer text-foreground-subtlest">Technical details</summary><span className="block break-all font-mono text-ui-caption text-foreground-subtlest">{iteration.startedAt} · model {model} · policy {fingerprint}</span></details>
                    {iteration.failure ? <span className="block break-words">{iteration.failure}</span> : null}
                  </li>
                );
              })}
            </ol>
          ) : <p className="text-ui-sm text-foreground-subtlest">{strings.noEvents}</p>
        ) : null}
      </section>

      <section className="min-w-0 overflow-hidden border border-border bg-surface p-2" data-testid="ai-director-report">
        <h2 className="mb-2 text-ui-lg font-semibold">{strings.report}</h2>
        {latestCampaign ? (
          <div className="grid min-w-0 gap-2">
            <p className="break-words text-ui-base">{latestCampaign.projects.map((project) => project.projectName).join(", ")} · {latestCampaign.state} · {formatBudgetLine(latestCampaign, strings)}</p>
            {latestCampaign.projects.map((project) => {
              const clean = project.iterations.filter((iteration) => iteration.outcome === "clean");
              const fixes = project.iterations.filter((iteration) => iteration.remediationApplied);
              const blocked = project.state === "BLOCKED" || project.state === "WAITING_AUTHORIZATION" || project.state === "NO_PROGRESS";
              const findings = project.findings.filter((finding) => !finding.resolved);
              const sourceId = project.sourceIdentity ?? project.iterations.at(-1)?.completedSourceIdentity ?? project.iterations.at(-1)?.sourceIdentity ?? "unknown";
              const gateInfo = project.verificationReceipt
                ? `tests=${project.verificationReceipt.testsPassed === true ? "PASS" : project.verificationReceipt.testsPassed === false ? "FAIL" : "UNVERIFIED"}, build=${project.verificationReceipt.buildMatches === true ? "MATCH" : "UNVERIFIED"}`
                : "gates: unverified";
              return (
                <div key={project.workspaceKey} className="min-w-0 overflow-hidden border border-border bg-background p-2">
                  <h3 className="break-words text-ui-base font-semibold">{project.projectName} · {project.directorLifecycle?.stage ?? project.state}{project.directorConclusionStatus ? ` (${project.directorConclusionStatus})` : ""}</h3>
                  <p className="break-words text-ui-sm">{strings.verifiedChecks}: {clean.length} · {strings.fixesApplied}: {fixes.length} · {gateInfo}</p>
                  <details className="text-ui-sm"><summary className="cursor-pointer text-foreground-subtlest">Technical details (source identity, campaign)</summary><span className="block break-all font-mono text-ui-caption">campaign: {latestCampaign.autopilotId} · source: {sourceId}</span></details>
                  {blocked || project.stop?.reason ? <p className="break-words text-ui-sm">{strings.blocked}: {project.stop?.reason ?? project.directorStopReason ?? project.state}</p> : null}
                  <p className="break-words text-ui-sm">{strings.openFindings}: {findings.length ? findings.map((finding) => finding.ticket).join("; ") : "0"}</p>
                </div>
              );
            })}
          </div>
        ) : <p className="text-ui-xs text-foreground-subtlest">{strings.noCampaigns}</p>}
      </section>
    </>
  );
}
