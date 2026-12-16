import { useState } from "react";
import { ClipboardCopy, ExternalLink, FileText, Play, RotateCcw, Wrench, X } from "lucide-react";
import {
  formatZaicodeAuditElapsed,
  zaicodeAuditIdle,
  zaicodeAuditStage,
  zaicodeAuditSteps,
  zaicodeAuditTotalMs,
  type ZaicodeAuditCampaign,
  type ZaicodeAuditStepState,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { openZaicodeSession } from "./zaicodeSessionNav.js";
import type { ZaicodeServices } from "./zaicodeServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * One audit campaign, read out the way AUDAPACK's widget does it (SRC-060):
 * a step per wave with its state and time, the stage in words, the total
 * time, where the current wave runs (its session, openable), which model, and
 * an idle watchdog. Finished waves copy to the clipboard in one click.
 */

const STEP_CLASS: Record<ZaicodeAuditStepState, string> = {
  done: "border-green-700/70 bg-green-900/30 text-green-300",
  active: "border-blue-600/80 bg-blue-900/40 text-blue-200 animate-pulse",
  waiting: "border-border text-foreground-subtlest",
  planned: "border-yellow-700/60 bg-yellow-900/20 text-yellow-300/80",
  failed: "border-red-700/70 bg-red-900/30 text-red-300",
  cancelled: "border-zinc-700 text-zinc-500 line-through",
};

const STEP_MARK: Record<ZaicodeAuditStepState, string> = {
  done: "✓",
  active: "●",
  waiting: "○",
  planned: "○",
  failed: "✕",
  cancelled: "–",
};

const IDLE_CLASS = {
  ok: "text-green-300",
  quiet: "text-yellow-300",
  stalled: "text-red-300",
  unknown: "text-foreground-subtlest",
} as const;

export function ZaicodeAuditCampaignCard({
  campaign,
  audits,
  now,
  onWork,
  onRetry,
  onFix,
  onCancel,
  onArchive,
}: {
  campaign: ZaicodeAuditCampaign;
  audits: NonNullable<ZaicodeServices["audits"]>;
  now: number;
  onWork: (campaignId: string) => void;
  onRetry: (campaignId: string) => void;
  onFix: (campaignId: string) => void;
  onCancel: (campaignId: string) => void;
  onArchive?: (campaignId: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [report, setReport] = useState<string | null>(null);
  const steps = zaicodeAuditSteps(campaign, now);
  const stage = zaicodeAuditStage(campaign);
  const total = zaicodeAuditTotalMs(campaign, now);
  const idle = zaicodeAuditIdle(campaign, now);
  const live = campaign.live ?? null;
  const active = campaign.status === "planned" || campaign.status === "running" || campaign.status === "blocked";
  const currentWave = campaign.waves[campaign.currentWaveIndex];
  const stopped = campaign.status === "blocked";
  const complete = campaign.status === "complete" && campaign.combined !== null && campaign.combined !== undefined;
  const delivery = campaign.delivery ?? null;
  // Once SAIPEN owns the findings, "Fix with SAIPEN" would have to refuse: the
  // repair belongs to the Work SAIPEN admits, not to a second queue job here.
  // Offering the button anyway would teach the operator that pressing it does
  // nothing, so it is replaced by the statement of where the work lives.
  const delegated = campaign.remediationOwner === "SAIPEN_OWNED" && delivery?.state === "delivered";

  const showCurrentReport = async () => {
    if (!currentWave?.reportFile) return;
    const markdown = await audits.readReport(campaign.campaignId, currentWave.waveId);
    setReport(markdown ?? fmt("zaicode.auditCampaign.noReportYet"));
  };
  const showCombined = async () => {
    if (!campaign.combined) return;
    const markdown = await audits.readCombined(campaign.campaignId);
    setReport(markdown ?? fmt("zaicode.auditCampaign.combinedNotOnDiskParen"));
  };
  const copyFinished = async () => {
    // Once it exists, the combined file IS the handoff -- copying the waves
    // back to back would drop the header, the digests and the chain.
    if (campaign.combined) {
      const combined = await audits.readCombined(campaign.campaignId);
      if (!combined) {
        toast(fmt("zaicode.auditCampaign.combinedNotOnDisk"));
        return;
      }
      await navigator.clipboard.writeText(combined);
      toast(fmt("zaicode.auditCampaign.copiedFile", { file: campaign.combined.file }));
      return;
    }
    const parts: string[] = [];
    for (const wave of campaign.waves) {
      if (wave.status !== "complete") continue;
      const markdown = await audits.readReport(campaign.campaignId, wave.waveId);
      if (markdown) parts.push(markdown.trim());
    }
    if (parts.length === 0) {
      toast(fmt("zaicode.auditCampaign.noFinishedWave"));
      return;
    }
    await navigator.clipboard.writeText(parts.join("\n\n---\n\n"));
    toast(parts.length === 1 ? fmt("zaicode.auditCampaign.copiedWaves", { count: parts.length }) : fmt("zaicode.auditCampaign.copiedWavesPlural", { count: parts.length }));
  };

  return (
    <div className="flex flex-col gap-1.5 border-b border-border/50 px-3 py-2 last:border-0" data-zaicode-audit-campaign={campaign.status}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-medium text-foreground">{campaign.projectName}</span>
        <span className="text-foreground-subtle">{stage.label}</span>
        <span className="font-mono text-foreground-subtlest">{stage.done}/{stage.total}</span>
        {total !== null ? (
          <span className="font-mono tabular-nums text-foreground-subtle" title={fmt("zaicode.auditCampaign.sinceQueuedTitle")}>
            ⏱ {formatZaicodeAuditElapsed(total)}
          </span>
        ) : null}
        {campaign.smartRunId ? (
          <span className="border border-border px-1 text-[10px] text-foreground-subtlest" title={fmt("zaicode.auditCampaign.autoStartedTitle")}>
            {fmt("zaicode.auditCampaign.autoWord")}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1">
          {campaign.status === "planned" ? (
            /* SRC-151:R008: a campaign held by the global wave switch is `planned` with an
               earlier wave already finished, so it is not being started -- it is being
               continued. Same button, honest label. */
            <button
              type="button"
              className="flex items-center gap-1 border border-border px-1.5 py-px hover:bg-hover"
              data-zaicode-sound="audit.start"
              title={campaign.autoAdvanceHeld ? fmt("zaicode.auditCampaign.startNextWaveTitle") : fmt("zaicode.auditCampaign.startNowTitle")}
              onClick={() => onWork(campaign.campaignId)}
            >
              <Play className="size-3" /> {campaign.autoAdvanceHeld ? fmt("zaicode.auditCampaign.continueWord") : fmt("zaicode.auditCampaign.startWord")}
            </button>
          ) : null}
          {currentWave?.reportFile ? (
            <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-px hover:bg-hover" title={fmt("zaicode.auditCampaign.showWaveReportTitle")} onClick={() => void showCurrentReport()}>
              <FileText className="size-3" /> {fmt("zaicode.auditCampaign.reportWord")}
            </button>
          ) : null}
          {campaign.combined ? (
            <button
              type="button"
              className="flex items-center gap-1 border border-border px-1.5 py-px hover:bg-hover"
              title={fmt("zaicode.auditCampaign.combinedHandoffLine", { file: campaign.combined.file, sha: campaign.combined.sha256 })}
              onClick={() => void showCombined()}
            >
              <FileText className="size-3" /> {fmt("zaicode.auditCampaign.handoffWord")}
            </button>
          ) : null}
          {stopped ? (
            <button
              type="button"
              className="flex items-center gap-1 border border-[var(--zaicode-highlight,var(--color-border-hover))] px-1.5 py-px hover:bg-hover"
              data-zaicode-sound="audit.start"
              title={fmt("zaicode.auditCampaign.rerunWaveTitle", { attempt: (currentWave?.attempt ?? 0) + 1 })}
              onClick={() => onRetry(campaign.campaignId)}
            >
              <RotateCcw className="size-3" /> {fmt("zaicode.auditCampaign.retryWave", { attempt: (currentWave?.attempt ?? 0) + 1 })}
            </button>
          ) : null}
          {complete && !delegated ? (
            <button
              type="button"
              className="flex items-center gap-1 border border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected px-1.5 py-px font-medium hover:bg-hover"
              data-zaicode-sound="audit.start"
              title={fmt("zaicode.auditCampaign.fixTaskTitle")}
              onClick={() => onFix(campaign.campaignId)}
            >
              <Wrench className="size-3" />
              {campaign.fixJobId ? fmt("zaicode.auditCampaign.fixingWithSaipen") : fmt("zaicode.auditCampaign.fixWithSaipen")}
            </button>
          ) : null}
          {stage.done > 0 ? (
            <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-px hover:bg-hover" title={fmt("zaicode.auditCampaign.copyAllWavesTitle")} onClick={() => void copyFinished()}>
              <ClipboardCopy className="size-3" /> {stage.done === stage.total ? fmt("zaicode.auditCampaign.copyHandoff") : fmt("zaicode.auditCampaign.copyDoneWaves")}
            </button>
          ) : null}
          {active ? (
            <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover" data-zaicode-sound="audit.cancel" title={fmt("zaicode.auditCampaign.cancelTitle")} onClick={() => onCancel(campaign.campaignId)}>
              <X className="size-3" /> {fmt("zaicode.auditCampaign.cancelWord")}
            </button>
          ) : null}
        </span>
            {onArchive && campaign.status !== "running" && live?.status !== "running" ? (
              <button type="button" className="border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover" title={fmt("zaicode.auditCampaign.archiveTitle")} onClick={() => onArchive(campaign.campaignId)}>{fmt("zaicode.auditCampaign.archiveWord")}</button>
            ) : null}
          </div>

      <ol className="flex flex-wrap items-stretch gap-1" aria-label={fmt("zaicode.auditCampaign.wavesTitle")}>
        {steps.map((step, index) => (
          <li key={step.ordinal} className="flex items-center gap-1">
            {index > 0 ? <span className="text-foreground-subtlest">→</span> : null}
            <span className={cn("flex items-center gap-1 border px-1.5 py-px font-mono text-[11px]", STEP_CLASS[step.state])} title={fmt("zaicode.auditCampaign.waveLine", { ordinal: step.ordinal, title: step.title, state: step.state })}>
              <span>{STEP_MARK[step.state]}</span>
              <span>{step.ordinal} {step.title}</span>
              {step.elapsedMs !== null ? <span className="opacity-80">{formatZaicodeAuditElapsed(step.elapsedMs)}</span> : null}
            </span>
          </li>
        ))}
      </ol>

      {live || idle ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-foreground-subtle">
          {live?.sessionId ? (
            <button
              type="button"
              className="flex items-center gap-1 underline decoration-dotted hover:text-foreground"
              title={fmt("zaicode.auditCampaign.openWaveSessionTitle")}
              onClick={() =>
                openZaicodeSession({
                  sessionId: live.sessionId!,
                  title: `A3 ${campaign.projectName}`,
                  workspacePath: campaign.workspacePath,
                })
              }
            >
              <ExternalLink className="size-3" /> {fmt("zaicode.auditCampaign.whereSession")}
            </button>
          ) : live ? (
            <span>{fmt("zaicode.auditCampaign.whereQueue", { status: live.status })}</span>
          ) : null}
          {live?.agentName ? <span>{fmt("zaicode.auditCampaign.agentLine", { name: live.agentName })}</span> : null}
          {live?.model ? <span>{fmt("zaicode.auditCampaign.modelLine", { model: live.model })}</span> : null}
          {live && live.attempt > 1 ? <span>{fmt("zaicode.auditCampaign.attemptLine", { attempt: live.attempt })}</span> : null}
          {idle ? (
            <span className={IDLE_CLASS[idle.level]} title={fmt("zaicode.auditCampaign.idleSinceQueueTitle")}>
              {idle.level === "unknown"
                ? fmt("zaicode.auditCampaign.idleUnknown")
                : fmt("zaicode.auditCampaign.idleAgo", { elapsed: formatZaicodeAuditElapsed(idle.idleMs!) })}
              {idle.level === "stalled" ? fmt("zaicode.auditCampaign.idleStuckSuffix") : idle.level === "quiet" ? fmt("zaicode.auditCampaign.idleQuietSuffix") : ""}
            </span>
          ) : null}
        </div>
      ) : null}

      {stopped ? (
        <p className="text-ui-sm text-red-300">
          {fmt("zaicode.auditCampaign.stoppedLine", { wave: currentWave?.waveId ?? "", reason: currentWave?.rejectReason ?? fmt("zaicode.auditCampaign.jobNotClean") })}
        </p>
      ) : null}
      {campaign.combined ? (
        <p className="text-ui-sm text-foreground-subtle">
          {fmt("zaicode.auditCampaign.handoffLine", { file: campaign.combined.file, sha: campaign.combined.sha256.slice(0, 12), findings: (campaign.findings ?? 0) === 1 ? fmt("zaicode.auditCampaign.findingsSoFar", { count: campaign.findings ?? 0 }) : fmt("zaicode.auditCampaign.findingsSoFarPlural", { count: campaign.findings ?? 0 }) })}
          {campaign.sourceDrift?.changed
            ? fmt("zaicode.auditCampaign.sourceMovedSuffix", { audited: campaign.sourceDrift.audited, atFix: campaign.sourceDrift.atFix })
            : ""}
          {campaign.fixJobId ? fmt("zaicode.auditCampaign.fixTaskSuffix", { status: campaign.remediationStatus ?? "queued" }) : ""}
        </p>
      ) : null}
      {/*
        Whether the audit reached the project's own SAIPEN inbox is the fact that
        decides who may act on it, so it is stated rather than implied by a
        button label. A failed delivery shows its class, because "the audit is
        finished but SAIPEN never got it" is actionable and must not look like
        "still working".
      */}
      {delivery ? (
        <p
          className={cn(
            "text-[11px]",
            delivery.state === "failed" ? "text-red-300" : "text-foreground-subtle",
          )}
          title={
            delivery.state === "delivered"
              ? fmt("zaicode.auditCampaign.publishedLine", { rel: delivery.rel ?? "", sha: delivery.bodySha256 })
              : delivery.failure ?? fmt("zaicode.auditCampaign.notPublishedYet")
          }
        >
          {delivery.state === "delivered" ? (
            <>
              {fmt("zaicode.auditCampaign.publishedToSaipen", { rel: delivery.rel ?? `audit/${delivery.layer}.md`, sha: delivery.bodySha256.slice(0, 12) })}
              {campaign.remediationOwner === "SAIPEN_OWNED"
                ? fmt("zaicode.auditCampaign.saipenOwnsSuffix")
                : fmt("zaicode.auditCampaign.reportsOnlySuffix")}
              {delivery.idempotent ? fmt("zaicode.auditCampaign.committedSuffix") : ""}
            </>
          ) : delivery.state === "failed" ? (
            <>
              {fmt("zaicode.auditCampaign.notDeliveredLine", { failureClass: delivery.failureClass ?? fmt("zaicode.auditCampaign.unknownWord") })}
              {delivery.nextAttemptAt ? fmt("zaicode.auditCampaign.retryingSuffix", { when: delivery.nextAttemptAt }) : fmt("zaicode.auditCampaign.willNotRetrySuffix")}
              {delivery.failure ? ` — ${delivery.failure}` : ""}
            </>
          ) : (
            <>{fmt("zaicode.auditCampaign.publishingToInbox")}</>
          )}
        </p>
      ) : null}
      {campaign.smartRunId && !campaign.combined && campaign.findings !== undefined ? (
        <p className="text-ui-sm text-foreground-subtle">
          {campaign.findings === 0
            ? fmt("zaicode.auditCampaign.noActionableFindings")
            : campaign.findings === 1
              ? fmt("zaicode.auditCampaign.findingsSoFar", { count: campaign.findings })
              : fmt("zaicode.auditCampaign.findingsSoFarPlural", { count: campaign.findings })}
        </p>
      ) : null}
      {report !== null ? (
        <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-t border-border/40 pt-1 text-ui-sm leading-relaxed text-foreground-subtle">
          {report}
        </pre>
      ) : null}
    </div>
  );
}
