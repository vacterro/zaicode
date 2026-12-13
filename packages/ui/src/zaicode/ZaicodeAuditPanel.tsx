/* eslint-disable max-lines -- Quick3 Factory: Batch Audits, Parallel Agent Workers, and Production Orchestration UX */
import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  FileText,
  Layers,
  ListChecks,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Server,
  Square,
  Users,
  Zap,
} from "lucide-react";
import {
  ZAICODE_AUDIT_PROFILE,
  formatZaicodeAuditElapsed,
  zaicodeAuditCampaignIsActive,
  zaicodeAuditProjectState,
  zaicodeAuditStageFacts,
  zaicodeAuditTotalMs,
  type ZaicodeAuditPostAuditPolicy,
  type ZaicodeAuditProjectState,
} from "@zcode/shared";
import { Switch } from "@/components/ui/switch.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import type { ZaicodeServices, ZaicodeWorkspaceContext } from "./zaicodeServices.js";
import { useZaicodeAuditStore, type ZaicodeAuditProject } from "./zaicodeAuditStore.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { readZaicodeKnownProjects } from "./zaicodeScheduler.js";
import { playZaicodeSound } from "./zaicodeSoundBus.js";
import { ZaicodeAutoSettingsPanel } from "./ZaicodeAutoSettings.js";
import { ZaicodeAuditAutopilotPanel } from "./ZaicodeAuditAutopilotPanel.js";
import { ZaicodeAuditCampaignCard } from "./ZaicodeAuditCampaignCard.js";
import { openZaicodeSession } from "./zaicodeSessionNav.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import {
  captureAllSessionDriftDetailed,
  exportDriftReviewPack,
} from "./zaicodeSessionDriftCapture.js";
import { validateDriftStorageRoot } from "./zaicodeDriftCaptureContract.js";
import { exportAllSessionDriftMarkdown } from "./zaicodeDriftNativeExport.js";
import { ZaicodeDriftSettings } from "./ZaicodeDriftSettings.js";
import { useDriftCaptureStore } from "./zaicodeDriftCaptureStore.js";
import { joinPath } from "./zaicodeDriftCaptureSupport.js";
import { useZaicodeSecondNow } from "./zaicodeSecondClock.js";
import { uiLocale } from "@/i18n/activeText.js";
/**
 * Quick3 Production-Grade Orchestration UX.
 * 4 clear areas:
 * Area A: Batch Setup (Multi-project admission, profile, capacity, model policy, workload summary)
 * Area B: Live Production (Summary metrics, active worker instances, truthful status)
 * Area C: Project Pipeline (Multi-wave progress table, wave badges, worker attribution, actions)
 * Area D: Consolidated Results (Completed batches & campaigns, combined handoffs, fix with SAIPEN)
 */

const STATE_LABEL_ID: Record<ZaicodeAuditProjectState, string> = {
  idle: "zaicode.audit.state.idle",
  planned: "zaicode.audit.state.planned",
  running: "zaicode.audit.state.running",
  stopped: "zaicode.audit.state.stopped",
  done: "zaicode.audit.state.done",
};

const STATE_CLASS: Record<ZaicodeAuditProjectState, string> = {
  idle: "border-border text-foreground-subtlest",
  planned: "border-yellow-700/60 text-yellow-300",
  running: "border-blue-600/70 text-blue-300",
  stopped: "border-red-700/70 text-red-300",
  done: "border-green-700/70 text-green-300",
};

const HISTORY_LIMIT = 12;
export function zaicodeAuditStageLabel(
  intl: { formatMessage: (d: { id: string }, v?: Record<string, string | number>) => string },
  campaignStatus: string,
  facts: { ordinal: number | null; total: number; done: number; title: string | null; waiting: boolean },
): string {
  switch (campaignStatus) {
    case "planned":
      return intl.formatMessage({ id: "zaicode.audit.stage.plannedNotStarted" });
    case "running":
      return facts.waiting
        ? intl.formatMessage(
            { id: "zaicode.audit.stage.queuedWave" },
            { ordinal: facts.ordinal ?? 0, total: facts.total, title: facts.title ?? "" },
          )
        : intl.formatMessage(
            { id: "zaicode.audit.stage.runningWave" },
            { ordinal: facts.ordinal ?? 0, total: facts.total, title: facts.title ?? "" },
          );
    case "blocked":
      return intl.formatMessage(
        { id: "zaicode.audit.stage.stoppedAt" },
        { ordinal: facts.ordinal ?? 0, total: facts.total, title: facts.title ?? "" },
      );
    case "cancelled":
      return intl.formatMessage(
        { id: "zaicode.audit.stage.cancelledAt" },
        { ordinal: facts.ordinal ?? 0, total: facts.total, title: facts.title ?? "" },
      );
    default:
      return intl.formatMessage(
        { id: "zaicode.audit.stage.doneOf" },
        { done: facts.done, total: facts.total },
      );
  }
}

export interface ZaicodeAuditPanelProps {
  services: ZaicodeServices;
  workspace: ZaicodeWorkspaceContext;
}

function nameOfPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** Evidence bytes the capture center knows about; the vault folder may hold more. */
function driftEvidenceBytes(): number {
  return Object.values(useDriftCaptureStore.getState().receipts).reduce(
    (sum, receipt) => sum + (receipt.fileSize ?? 0),
    0,
  );
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function ZaicodeAuditPanel({ services, workspace }: ZaicodeAuditPanelProps) {
  const { intl } = useZCodeIntl();
  const store = useZaicodeAuditStore();
  const audits = services.audits;
  const baseServices = useOptionalBaseWorkspaceServices();
  const platform = useOptionalPlatform();
  // SRC-610:R001: the window's one shared, visibility-aware clock.
  const now = useZaicodeSecondNow(Boolean(audits));
  const [archiving, setArchiving] = useState(false);
  const [startingBatch, setStartingBatch] = useState(false);
  const [capturingDrift, setCapturingDrift] = useState(false);
  const [exportingDrift, setExportingDrift] = useState(false);
  const [savingAllDrift, setSavingAllDrift] = useState(false);
  const [pendingBatchAction, setPendingBatchAction] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set([workspace.workspacePath]));
  /**
   * What happens after the three waves finish and the combined handoff is
   * validated. REPORTS_ONLY is the default on purpose: a finished audit is
   * evidence, not permission to edit the project. AUDIT_AND_FIX reuses the same
   * REPORTS_ONLY generation and hands the validated findings to the project's
   * own SAIPEN inbox, where an admitted executor owns the repair -- the batch
   * never becomes a second implementer itself.
   */
  const [postAuditPolicy, setPostAuditPolicy] = useState<ZaicodeAuditPostAuditPolicy>("REPORTS_ONLY");

  const projects: ZaicodeAuditProject[] = useMemo(() => {
    const known = readZaicodeKnownProjects().map((project) => ({
      workspaceKey: project.key,
      workspacePath: project.path,
      projectName: project.name || nameOfPath(project.path),
    }));
    if (!known.some((project) => project.workspacePath === workspace.workspacePath)) {
      known.unshift({
        workspaceKey: workspace.workspaceKey,
        workspacePath: workspace.workspacePath,
        projectName: nameOfPath(workspace.workspacePath),
      });
    }
    return known;
  }, [workspace.workspaceKey, workspace.workspacePath]);

  const running = store.campaigns.some((campaign) => campaign.status === "running");

  useEffect(() => {
    if (audits) void store.refresh(audits, services.jobs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audits, services.jobs]);

  useEffect(() => {
    if (!audits) return;
    const handlePoll = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void useZaicodeAuditStore.getState().refresh(audits, services.jobs);
    };
    const poll = window.setInterval(handlePoll, running ? 3000 : 8000);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        void useZaicodeAuditStore.getState().refresh(audits, services.jobs);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      window.clearInterval(poll);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [audits, services.jobs, running]);

  if (!audits) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center">
        <p className="text-ui-xs text-foreground-muted">
          {intl.formatMessage({ id: "zaicode.audit.hostMissing" })}
        </p>
      </div>
    );
  }

  const chosen = projects.filter((project) => selected.has(project.workspacePath));

  const toggle = (path: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const startBatch = async (planOnly: boolean) => {
    if (chosen.length === 0 || startingBatch) return;
    setStartingBatch(true);
    try {
      const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const result = await store.createBatch(audits, {
        requestId,
        projects: chosen,
        planOnly,
        workerCapacity: store.globalConcurrency,
        autoWaves: store.autoWaves,
        postAuditPolicy,
      });
      playZaicodeSound(planOnly ? "audit.plan" : "audit.start");
      if (result) {
        const repairNote =
          postAuditPolicy === "FIX_WITH_SAIPEN" && !planOnly
            ? intl.formatMessage({ id: "zaicode.audit.toast.repairNote" })
            : "";
        toast(
          (planOnly
            ? intl.formatMessage({ id: "zaicode.audit.toast.planned" }, { admitted: result.admittedCount, skipped: result.skippedCount, duplicates: result.duplicateCount })
            : intl.formatMessage({ id: "zaicode.audit.toast.started" }, { admitted: result.admittedCount, capacity: store.globalConcurrency })) +
            repairNote,
        );
      }
    } finally {
      setStartingBatch(false);
    }
  };

  const changeCapacity = async (delta: number) => {
    const next = Math.max(1, Math.min(16, store.globalConcurrency + delta));
    await store.setGlobalConcurrency(services.jobs, next);
  };

  const handleBatchPause = async (batchId: string) => {
    if (pendingBatchAction) return;
    setPendingBatchAction(`${batchId}:pause`);
    try {
      const batch = await store.pauseBatch(audits, batchId);
      if (!batch) {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchPauseRejected" }, { batchId }));
        return;
      }
      if (batch.status === "paused") {
        const busy = store.activeWorkers.filter((w) => w.batchId === batchId).length;
        if (busy > 0) {
          toast(intl.formatMessage({ id: "zaicode.audit.toast.batchPausedBusy" }, { batchId, count: busy }));
        } else {
          toast(intl.formatMessage({ id: "zaicode.audit.toast.batchPaused" }, { batchId }));
        }
      } else {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchPauseRequested" }, { batchId, status: batch.status }));
      }
    } catch (err) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.failedPause" }, { error: String(err) }));
    } finally {
      setPendingBatchAction(null);
    }
  };

  const handleBatchResume = async (batchId: string) => {
    if (pendingBatchAction) return;
    setPendingBatchAction(`${batchId}:resume`);
    try {
      const batch = await store.resumeBatch(audits, batchId);
      if (!batch) {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchResumeRejected" }, { batchId }));
        return;
      }
      if (batch.status === "running") {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchResumed" }, { batchId }));
      } else {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchResumeRequested" }, { batchId, status: batch.status }));
      }
    } catch (err) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.failedResume" }, { error: String(err) }));
    } finally {
      setPendingBatchAction(null);
    }
  };

  const handleBatchStop = async (batchId: string) => {
    if (pendingBatchAction) return;
    const confirmed = await useConfirmDialogStore.getState().requestConfirmation({
      title: intl.formatMessage({ id: "zaicode.audit.confirm.stopTitle" }, { batchId }),
      description: intl.formatMessage({ id: "zaicode.audit.confirm.stopDesc" }),
      confirmLabel: intl.formatMessage({ id: "zaicode.audit.confirm.stopLabel" }),
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    setPendingBatchAction(`${batchId}:stop`);
    try {
      const batch = await store.stopBatch(audits, batchId);
      if (!batch) {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchStopRejected" }, { batchId }));
        return;
      }
      if (batch.status === "cancelled") {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchStopped" }, { batchId }));
      } else if (batch.status === "stopping" || batch.status === "stop_requested") {
        const busy = store.activeWorkers.filter((w) => w.batchId === batchId).length;
        toast(intl.formatMessage({ id: "zaicode.audit.toast.stopRequested" }, { batchId, count: busy }));
      } else if (batch.status === "stop_partial") {
        const failedCount = batch.stopDetails?.failedCampaignIds.length ?? 1;
        toast(intl.formatMessage({ id: "zaicode.audit.toast.stopPartial" }, { batchId, count: failedCount }));
      } else if (batch.status === "stop_failed") {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.stopFailed" }, { batchId }));
      } else {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchStopRequested" }, { batchId, status: batch.status }));
      }
    } catch (err) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.failedStop" }, { error: String(err) }));
    } finally {
      setPendingBatchAction(null);
    }
  };

  const handleBatchRetry = async (batchId: string) => {
    if (pendingBatchAction) return;
    setPendingBatchAction(`${batchId}:retry`);
    try {
      const batch = await store.retryBatch(audits, batchId, "blocked_only");
      if (!batch) {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.batchRetryRejected" }, { batchId }));
        return;
      }
      if (batch.status === "cancelled") {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.retryCancelled" }, { batchId }));
      } else {
        toast(intl.formatMessage({ id: "zaicode.audit.toast.retrying" }, { batchId }));
      }
    } catch (err) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.failedRetry" }, { error: String(err) }));
    } finally {
      setPendingBatchAction(null);
    }
  };

  const active = store.campaigns.filter(zaicodeAuditCampaignIsActive);

  /**
   * Run one campaign action and report a refusal where the operator can see it.
   * `fixWithSaipen` refuses on purpose once SAIPEN owns a published audit, and a
   * refusal nobody sees is indistinguishable from a button that does nothing.
   */
  const runCampaignAction = async (label: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (err) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.actionFailed" }, { label, error: err instanceof Error ? err.message : String(err) }));
    }
  };

  const history = store.campaigns
    .filter((campaign) => !zaicodeAuditCampaignIsActive(campaign))
    .slice(0, HISTORY_LIMIT);
  const archivable = store.campaigns.filter(
    (campaign) =>
      campaign.status !== "running" &&
      campaign.live?.status !== "running" &&
      campaign.remediationStatus !== "running",
  );

  const archiveIdle = async () => {
    if (archiving) return;
    setArchiving(true);
    try {
      for (const campaign of archivable) {
        await store.archive(audits, campaign.campaignId);
        if (useZaicodeAuditStore.getState().error) break;
      }
    } finally {
      setArchiving(false);
    }
  };

  const captureDrift = async () => {
    if (capturingDrift) return;
    const fileService = baseServices?.fileService;
    const sessionService = baseServices?.zcodeSessionService;
    if (!fileService || !sessionService) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.hostUnavailable" }), { variant: "warning" });
      return;
    }
    setCapturingDrift(true);
    try {
      const workspace = await fileService.ensureConversationWorkspace();
      const settings = useDriftCaptureStore.getState().settings;
      const validation = validateDriftStorageRoot(settings.storageRoot);
      if (!validation.ok) {
        toast(validation.reason ?? intl.formatMessage({ id: "zaicode.audit.toast.invalidStorage" }), { variant: "warning" });
        return;
      }
      const vaultRoot = settings.storageRoot.trim() || `${workspace.path.replace(/[\\/]+$/, "")}/session-drift-vault`;
      const summary = await captureAllSessionDriftDetailed({
        fileService,
        sessionService,
        vaultRoot,
        concurrency: settings.concurrency,
        skipUnchanged: settings.skipUnchanged,
        forceRecapture: settings.forceRecapture,
        includeProtocolContext: settings.includeProtocolContext,
        includeHistorical: settings.includeHistorical,
        includeHelperSessions: settings.includeHelperSessions,
        includeDisabledProjects: settings.includeDisabledProjects,
        captureAttachmentsByReference: settings.captureAttachmentsByReference,
        app: { version: "0.0.3", commit: "", buildTime: "" },
      });
      const failedProjects = summary.discovery.failedProjects;
      const failedSessions = summary.failed
        ? intl.formatMessage({ id: "zaicode.audit.toast.failedSessionsSuffix" }, { count: summary.failed })
        : "";
      const suffix = failedProjects
        ? intl.formatMessage({ id: "zaicode.audit.toast.failedProjectsSuffix" }, { count: failedProjects })
        : "";
      const skippedProjects = summary.discovery.skippedProjects.length;
      const skippedSuffix = skippedProjects
        ? intl.formatMessage({ id: "zaicode.audit.toast.skippedProjectsSuffix" }, { count: skippedProjects })
        : "";
      toast(
        intl.formatMessage({ id: "zaicode.audit.toast.driftCaptureSummary" }, { status: summary.status, committed: summary.committed, total: summary.total, failedSessions, failedProjects: suffix, skippedSuffix }),
        { variant: summary.status === "COMPLETE" ? "info" : "warning" },
      );
      if (settings.notifyOnComplete) {
        platform?.showTaskNotification({
          taskId: `drift-capture-${summary.batchId}`,
          status: summary.status === "FAILED" ? "failed" : "completed",
          title: intl.formatMessage({ id: "zaicode.audit.notify.driftCaptureTitle" }, { status: summary.status.toLowerCase() }),
          body: intl.formatMessage({ id: "zaicode.audit.notify.driftCaptureBody" }, { committed: summary.committed, total: summary.total, failedProjects: suffix }),
        });
      }
      const vaultBytes = driftEvidenceBytes();
      if (settings.maxStorageWarningBytes > 0 && vaultBytes > settings.maxStorageWarningBytes) {
        toast(
          intl.formatMessage({ id: "zaicode.audit.toast.driftEvidenceAbove" }, { actual: formatBytes(vaultBytes), limit: formatBytes(settings.maxStorageWarningBytes) }),
          { variant: "warning" },
        );
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      setCapturingDrift(false);
    }
  };

  const exportDrift = async () => {
    if (exportingDrift) return;
    const fileService = baseServices?.fileService;
    if (!fileService) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.hostUnavailable" }), { variant: "warning" });
      return;
    }
    setExportingDrift(true);
    try {
      const workspace = await fileService.ensureConversationWorkspace();
      const settings = useDriftCaptureStore.getState().settings;
      const validation = validateDriftStorageRoot(settings.storageRoot);
      if (!validation.ok) {
        toast(validation.reason ?? intl.formatMessage({ id: "zaicode.audit.toast.invalidStorage" }), { variant: "warning" });
        return;
      }
      const vaultRoot = settings.storageRoot.trim() || `${workspace.path.replace(/[\\/]+$/, "")}/session-drift-vault`;
      const pack = await exportDriftReviewPack({
        fileService,
        vaultRoot,
        format: settings.exportBundleFormat,
        splitPartBytes: settings.exportSplitPartBytes,
        exportBinaryAttachments: settings.exportBinaryAttachments,
      });
      toast(
        intl.formatMessage({ id: "zaicode.audit.toast.reviewPack" }, { dir: pack.exportDir, sessions: pack.sessions, problems: pack.problems, parts: pack.parts }),
      );
      if (settings.notifyOnComplete) {
        platform?.showTaskNotification({
          taskId: `drift-export-${pack.exportDir}`,
          status: "completed",
          title: intl.formatMessage({ id: "zaicode.audit.notify.reviewPackTitle" }),
          body: intl.formatMessage({ id: "zaicode.audit.notify.reviewPackBody" }, { sessions: pack.sessions, problems: pack.problems }),
        });
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      setExportingDrift(false);
    }
  };

  // T-477 Save All: every captured session becomes one loose .md file in the
  // durable archive, then the whole set is offered as one native file drop.
  const saveAllDrift = async () => {
    if (savingAllDrift) return;
    const fileService = baseServices?.fileService;
    if (!fileService) {
      toast(intl.formatMessage({ id: "zaicode.audit.toast.hostUnavailable" }), { variant: "warning" });
      return;
    }
    const settings = useDriftCaptureStore.getState().settings;
    const validation = validateDriftStorageRoot(settings.storageRoot);
    if (!validation.ok) {
      toast(validation.reason ?? intl.formatMessage({ id: "zaicode.audit.toast.invalidStorage" }), { variant: "warning" });
      return;
    }
    setSavingAllDrift(true);
    try {
      const workspaceService = await fileService.ensureConversationWorkspace();
      const vaultRoot =
        settings.storageRoot.trim() || `${workspaceService.path.replace(/[\\/]+$/, "")}/session-drift-vault`;
      const receipts = Object.values(useDriftCaptureStore.getState().receipts);
      const result = await exportAllSessionDriftMarkdown({
        fileService,
        archiveRoot: joinPath(vaultRoot, "archive"),
        writeClipboardFiles: platform?.writeClipboardFiles
          ? (paths) => platform.writeClipboardFiles!(paths)
          : undefined,
        receipts,
      });
      const dropped = result.clipboard.placed
        ? intl.formatMessage({ id: "zaicode.audit.toast.clipboardFiles" }, { count: result.clipboard.files })
        : intl.formatMessage({ id: "zaicode.audit.toast.clipboardUnavailable" }, { reason: result.clipboard.reason });
      toast(
        intl.formatMessage({ id: "zaicode.audit.toast.savedToArchive" }, { files: result.files.length, total: receipts.length, drop: dropped, problemsSuffix: result.problems.length ? intl.formatMessage({ id: "zaicode.audit.toast.saveProblemsSuffix" }, { count: result.problems.length }) : "" }),
        { variant: result.problems.length ? "warning" : "info" },
      );
      if (settings.notifyOnComplete) {
        platform?.showTaskNotification({
          taskId: `drift-save-all-${Date.now()}`,
          status: result.problems.length ? "failed" : "completed",
          title: intl.formatMessage({ id: "zaicode.audit.notify.savedTitle" }),
          body: intl.formatMessage({ id: "zaicode.audit.notify.savedBody" }, { files: result.files.length, problems: result.problems.length }),
        });
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      setSavingAllDrift(false);
    }
  };

  const totalProjects = projects.length;
  const busySlots = store.activeWorkers.length;
  const queuedCampaigns = store.campaigns.filter((c) => c.status === "planned").length;
  const runningCampaigns = store.campaigns.filter((c) => c.status === "running").length;
  const blockedCampaigns = store.campaigns.filter((c) => c.status === "blocked").length;
  const completedCampaigns = store.campaigns.filter((c) => c.status === "complete").length;

  return (
    <div
      className="flex h-full min-h-0 flex-col text-ui-xs"
      data-zaicode-audit-center
      data-zaicode-help="audit"
    >
      {/* Top Banner / Global Controls */}
      <div className="flex shrink-0 flex-col gap-1 border-b border-border bg-surface/50 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ListChecks className="size-4 text-[var(--zaicode-highlight,#82aaff)]" />
            <span className="text-ui-sm font-semibold text-foreground">
              {intl.formatMessage({ id: "zaicode.audit.title" })}
            </span>
            <span className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10px] uppercase text-foreground-subtle">
              {ZAICODE_AUDIT_PROFILE.label} v{ZAICODE_AUDIT_PROFILE.version}
            </span>
            {store.syncState === "STALE" ? (
              <span
                className="rounded border border-warning/60 bg-warning/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-warning"
                title={intl.formatMessage({ id: "zaicode.audit.staleTitle" })}
              >
                {intl.formatMessage({ id: "zaicode.audit.staleBadge" })}
              </span>
            ) : store.syncState === "HOST_UNAVAILABLE" ? (
              <span
                className="rounded border border-error/60 bg-error/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-error"
                title={store.error ?? intl.formatMessage({ id: "zaicode.audit.hostUnavailableTitle" })}
              >
                {intl.formatMessage({ id: "zaicode.audit.hostUnavailable" })}
              </span>
            ) : store.syncState === "PARTIAL" ? (
              <span
                className="rounded border border-warning/60 bg-warning/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-warning"
                title={store.error ?? intl.formatMessage({ id: "zaicode.audit.partialSyncTitle" })}
              >
                {intl.formatMessage({ id: "zaicode.audit.partialSync" })}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              className="shrink-0 border border-border bg-surface px-2 py-0.5 text-foreground-subtle hover:bg-hover disabled:opacity-50"
              disabled={archiving || archivable.length === 0}
              title={intl.formatMessage({ id: "zaicode.audit.archiveIdleTitle" })}
              onClick={() => void archiveIdle()}
            >
              {archiving ? intl.formatMessage({ id: "zaicode.audit.archiving" }) : intl.formatMessage({ id: "zaicode.audit.archiveIdle" }, { count: archivable.length })}
            </button>
            <button
              type="button"
              className="shrink-0 border border-border bg-surface px-2 py-0.5 text-foreground-subtle hover:bg-hover disabled:opacity-50"
              disabled={capturingDrift}
              title={intl.formatMessage({ id: "zaicode.audit.captureDriftTitle" })}
              onClick={() => void captureDrift()}
            >
              {capturingDrift ? intl.formatMessage({ id: "zaicode.audit.capturing" }) : intl.formatMessage({ id: "zaicode.audit.captureAllDrift" })}
            </button>
            <button
              type="button"
              className="shrink-0 border border-border bg-surface px-2 py-0.5 text-foreground-subtle hover:bg-hover disabled:opacity-50"
              disabled={exportingDrift}
              title={intl.formatMessage({ id: "zaicode.audit.exportDriftTitle" })}
              onClick={() => void exportDrift()}
            >
              {exportingDrift ? intl.formatMessage({ id: "zaicode.audit.exporting" }) : intl.formatMessage({ id: "zaicode.audit.exportDriftPack" })}
            </button>
            <button
              type="button"
              className="shrink-0 border border-border bg-surface px-2 py-0.5 text-foreground-subtle hover:bg-hover disabled:opacity-50"
              disabled={savingAllDrift}
              title={intl.formatMessage({ id: "zaicode.audit.saveAllTitle" })}
              onClick={() => void saveAllDrift()}
            >
              {savingAllDrift ? intl.formatMessage({ id: "zaicode.audit.savingFiles" }) : intl.formatMessage({ id: "zaicode.audit.saveAllFiles" })}
            </button>
          </div>
        </div>

        <ZaicodeDriftSettings
          defaultStorageRoot={`${workspace.workspacePath.replace(/[/]+$/, "")}/session-drift-vault`}
        />

        {store.error ? (
          <div
            role="alert"
            className="flex items-center gap-1.5 border border-error/50 bg-error/10 px-2 py-1 text-ui-xs text-error"
          >
            <span className="font-semibold">{intl.formatMessage({ id: "zaicode.audit.syncNotice" })}</span>
            <span>{store.error}</span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-x-4 text-foreground-subtle" data-zaicode-auditor>
          <span>
            {intl.formatMessage({ id: "zaicode.audit.auditorTemplate" })}{" "}
            {store.auditor ? (
              <>
                <strong className="font-medium text-foreground">{store.auditor.name}</strong>
                {" · "}
                <span className="font-mono">{store.auditor.model ?? intl.formatMessage({ id: "zaicode.audit.defaultModel" })}</span>
              </>
            ) : (
              <span>{intl.formatMessage({ id: "zaicode.audit.noAuditorYet" })}</span>
            )}
          </span>
          <span className="text-foreground-subtlest">
            {intl.formatMessage({ id: "zaicode.audit.sequentialWaves" })}
          </span>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* ================= AREA A: BATCH SETUP ================= */}
        <section
          className="border-b border-border bg-background px-3 py-2.5"
          aria-label={intl.formatMessage({ id: "zaicode.audit.areaA" })}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Layers className="size-3.5 text-foreground-subtle" />
              <span className="font-semibold uppercase tracking-wider text-foreground">
                {intl.formatMessage({ id: "zaicode.audit.areaA" })}
              </span>
            </div>
            <div className="flex items-center gap-1 text-[11px] text-foreground-subtle">
              <span>{intl.formatMessage({ id: "zaicode.audit.selected" })}</span>
              <strong className="font-medium text-foreground">{chosen.length}</strong>
              <span>{intl.formatMessage({ id: "zaicode.audit.ofProjects" }, { total: projects.length })}</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {/* Project Picker Column */}
            <div className="flex flex-col rounded border border-border bg-surface/30 p-2">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-medium text-foreground">{intl.formatMessage({ id: "zaicode.audit.selectProjects" })}</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="border border-border bg-surface px-1 text-[10px] hover:bg-hover"
                    onClick={() => setSelected(new Set(projects.map((p) => p.workspacePath)))}
                  >
                    {intl.formatMessage({ id: "zaicode.audit.all" })}
                  </button>
                  <button
                    type="button"
                    className="border border-border bg-surface px-1 text-[10px] hover:bg-hover"
                    onClick={() => setSelected(new Set())}
                  >
                    {intl.formatMessage({ id: "zaicode.audit.none" })}
                  </button>
                  <button
                    type="button"
                    className="border border-border bg-surface px-1 text-[10px] hover:bg-hover"
                    onClick={() => setSelected(new Set([workspace.workspacePath]))}
                  >
                    {intl.formatMessage({ id: "zaicode.audit.current" })}
                  </button>
                </div>
              </div>

              <div className="flex max-h-48 flex-col overflow-y-auto divide-y divide-border/40">
                {projects.map((project) => {
                  const { state, campaign } = zaicodeAuditProjectState(
                    store.campaigns,
                    project.workspacePath,
                  );
                  const isCurrent = project.workspacePath === workspace.workspacePath;
                  return (
                    <label
                      key={project.workspacePath}
                      className={cn(
                        "flex cursor-pointer items-center gap-2 px-1 py-1 hover:bg-hover/80",
                        isCurrent && "bg-selected/30",
                      )}
                    >
                      <Checkbox
                        checked={selected.has(project.workspacePath)}
                        onCheckedChange={() => toggle(project.workspacePath)}
                        aria-label={intl.formatMessage({ id: "zaicode.audit.selectForBatch" }, { name: project.projectName })}
                      />
                      <span
                        className="min-w-0 flex-1 truncate font-medium text-foreground"
                        title={project.workspacePath}
                      >
                        {project.projectName}
                      </span>
                      {campaign && state !== "idle" ? (
                        <span className="text-[10px] text-foreground-subtle">
                          {zaicodeAuditStageLabel(intl, campaign.status, zaicodeAuditStageFacts(campaign))}
                        </span>
                      ) : null}
                      <span
                        className={cn(
                          "shrink-0 border px-1 text-[9px] uppercase",
                          STATE_CLASS[state],
                        )}
                      >
{intl.formatMessage({ id: STATE_LABEL_ID[state] })}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* Capacity & Wave Policy Column */}
            <div className="flex flex-col justify-between rounded border border-border bg-surface/30 p-2">
              <div>
                <span className="font-medium text-foreground">{intl.formatMessage({ id: "zaicode.audit.capacityTitle" })}</span>

                {/* Worker Capacity Stepper */}
                <div className="mt-2 flex items-center justify-between border-b border-border/50 pb-2">
                  <div>
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <Users className="size-3 text-foreground-subtle" />
                      <span>{intl.formatMessage({ id: "zaicode.audit.globalCapacity" })}</span>
                      <span className="font-mono text-ui-sm text-[var(--zaicode-highlight,#82aaff)]">
                        {store.globalConcurrency}
                      </span>
                    </div>
                    <p className="text-[10px] text-foreground-subtlest">
                      {intl.formatMessage({ id: "zaicode.audit.capacityHint" })}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={store.globalConcurrency <= 1}
                      onClick={() => void changeCapacity(-1)}
                      className="size-5 border border-border bg-surface font-mono hover:bg-hover disabled:opacity-40"
                    >
                      -
                    </button>
                    <button
                      type="button"
                      disabled={store.globalConcurrency >= 16}
                      onClick={() => void changeCapacity(1)}
                      className="size-5 border border-border bg-surface font-mono hover:bg-hover disabled:opacity-40"
                    >
                      +
                    </button>
                  </div>
                </div>

                {/* Auto-waves switch */}
                <div className="mt-2 flex items-center justify-between border-b border-border/50 pb-2">
                  <div>
                    <span className="font-medium text-foreground">{intl.formatMessage({ id: "zaicode.audit.autoAdvance" })}</span>
                    <p className="text-[10px] text-foreground-subtlest">
                      {intl.formatMessage({ id: "zaicode.audit.autoAdvanceHint" })}
                    </p>
                  </div>
                  <Switch
                    checked={store.autoWaves}
                    aria-label={intl.formatMessage({ id: "zaicode.audit.autoAdvance" })}
                    onCheckedChange={(enabled) => void store.setAutoWaves(audits, enabled)}
                  />
                </div>

                {/* After the audit: report, or hand the findings to SAIPEN */}
                <div className="mt-2 flex items-center justify-between border-b border-border/50 pb-2">
                  <div className="min-w-0">
                    <span className="font-medium text-foreground">{intl.formatMessage({ id: "zaicode.audit.afterAudit" })}</span>
                    <p className="text-[10px] text-foreground-subtlest">
                      {postAuditPolicy === "REPORTS_ONLY"
                        ? intl.formatMessage({ id: "zaicode.audit.reportsOnlyHint" })
                        : intl.formatMessage({ id: "zaicode.audit.fixHint" })}
                    </p>
                  </div>
                  <select
                    aria-label={intl.formatMessage({ id: "zaicode.audit.afterAudit" })}
                    className="border border-border bg-surface px-1 py-0.5"
                    value={postAuditPolicy}
                    disabled={startingBatch}
                    onChange={(event) =>
                      setPostAuditPolicy(event.target.value as ZaicodeAuditPostAuditPolicy)
                    }
                  >
                    <option value="REPORTS_ONLY">{intl.formatMessage({ id: "zaicode.audit.reportsOnlyOption" })}</option>
                    <option value="FIX_WITH_SAIPEN">{intl.formatMessage({ id: "zaicode.audit.fixOption" })}</option>
                  </select>
                </div>

                {/* Expected Workload */}
                <div className="mt-2 rounded bg-surface/70 p-2 text-[11px] text-foreground-subtle">
                  <div className="flex items-center justify-between">
                    <span>{intl.formatMessage({ id: "zaicode.audit.expectedWorkload" })}</span>
                    <strong className="text-foreground">
                      {intl.formatMessage({ id: "zaicode.audit.workloadValue" }, { projects: chosen.length, tasks: chosen.length * 3 })}
                    </strong>
                  </div>
                  <div className="mt-0.5 text-[10px] text-foreground-subtlest">
                    {intl.formatMessage({ id: "zaicode.audit.workloadHint" }, { capacity: store.globalConcurrency })}
                  </div>
                </div>
              </div>

              {/* Start & Plan Actions */}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={chosen.length === 0 || startingBatch}
                  className="flex flex-1 items-center justify-center gap-1.5 border border-[var(--zaicode-highlight,#82aaff)] bg-selected px-3 py-1 font-semibold text-foreground hover:bg-hover disabled:opacity-40"
                  onClick={() => void startBatch(false)}
                >
                  <Play className="size-3.5 fill-current" />
                  <span>{intl.formatMessage({ id: "zaicode.audit.startBatch" }, { count: chosen.length })}</span>
                </button>
                <button
                  type="button"
                  disabled={chosen.length === 0 || startingBatch}
                  className="flex items-center gap-1 border border-border bg-surface px-2.5 py-1 text-foreground-subtle hover:bg-hover disabled:opacity-40"
                  onClick={() => void startBatch(true)}
                >
                  <Plus className="size-3" />
                  <span>{intl.formatMessage({ id: "zaicode.audit.planOnly" })}</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* ================= AREA B: LIVE PRODUCTION ================= */}
        <section
          className="border-b border-border bg-surface/10 px-3 py-2.5"
          aria-label={intl.formatMessage({ id: "zaicode.audit.areaB" })}
        >
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Server className="size-3.5 text-foreground-subtle" />
              <span className="font-semibold uppercase tracking-wider text-foreground">
                {intl.formatMessage({ id: "zaicode.audit.areaBTitle" })}
              </span>
            </div>
            <div className="flex items-center gap-1 text-[11px] text-foreground-subtle">
              <span>{intl.formatMessage({ id: "zaicode.audit.capacityUtil" })}</span>
              <strong className="font-mono text-foreground">
                {Math.round((busySlots / Math.max(1, store.globalConcurrency)) * 100)}%
              </strong>
            </div>
          </div>

          {/* Metric Chips */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            <div className="flex flex-col rounded border border-border bg-surface/40 p-2">
              <span className="text-[10px] uppercase text-foreground-subtle">{intl.formatMessage({ id: "zaicode.audit.metricTotalProjects" })}</span>
              <span className="font-mono text-ui-base font-semibold text-foreground">
                {totalProjects}
              </span>
            </div>
            <div className="flex flex-col rounded border border-border bg-surface/40 p-2">
              <span className="text-[10px] uppercase text-foreground-subtle">{intl.formatMessage({ id: "zaicode.audit.metricWorkerSlots" })}</span>
              <div className="flex items-baseline gap-1 font-mono text-ui-base font-semibold">
                <span className={busySlots > 0 ? "text-blue-400" : "text-foreground"}>
                  {busySlots}
                </span>
                <span className="text-ui-xs text-foreground-subtle">/ {store.globalConcurrency}</span>
              </div>
            </div>
            <div className="flex flex-col rounded border border-border bg-surface/40 p-2">
              <span className="text-[10px] uppercase text-foreground-subtle">{intl.formatMessage({ id: "zaicode.audit.metricRunning" })}</span>
              <span className="font-mono text-ui-base font-semibold text-blue-400">
                {runningCampaigns}
              </span>
            </div>
            <div className="flex flex-col rounded border border-border bg-surface/40 p-2">
              <span className="text-[10px] uppercase text-foreground-subtle">{intl.formatMessage({ id: "zaicode.audit.metricQueued" })}</span>
              <span className="font-mono text-ui-base font-semibold text-yellow-400">
                {queuedCampaigns}
              </span>
            </div>
            <div className="flex flex-col rounded border border-border bg-surface/40 p-2">
              <span className="text-[10px] uppercase text-foreground-subtle">{intl.formatMessage({ id: "zaicode.audit.metricBlocked" })}</span>
              <span className="font-mono text-ui-base font-semibold text-red-400">
                {blockedCampaigns}
              </span>
            </div>
            <div className="flex flex-col rounded border border-border bg-surface/40 p-2">
              <span className="text-[10px] uppercase text-foreground-subtle">{intl.formatMessage({ id: "zaicode.audit.metricCompleted" })}</span>
              <span className="font-mono text-ui-base font-semibold text-green-400">
                {completedCampaigns}
              </span>
            </div>
          </div>

          {/* Active Workers Detail List */}
          <div className="mt-2.5">
            <div className="mb-1 text-[11px] font-medium text-foreground-subtle">
              {intl.formatMessage({ id: "zaicode.audit.activeWorkers" }, { count: store.activeWorkers.length })}
            </div>
            {store.activeWorkers.length === 0 ? (
              <div className="rounded border border-dashed border-border p-2 text-center text-foreground-subtlest">
                {intl.formatMessage({ id: "zaicode.audit.noActiveWorkers" })}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {store.activeWorkers.map((worker) => (
                  <div
                    key={worker.workerId}
                    className="flex flex-col justify-between rounded border border-blue-600/50 bg-blue-950/20 p-2 text-[11px]"
                  >
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-foreground truncate" title={worker.projectName}>
                          {worker.projectName}
                        </span>
                        <span className="flex items-center gap-1 rounded bg-blue-900/60 px-1 text-[9px] uppercase font-mono text-blue-200">
                          <span className="size-1.5 rounded-full bg-blue-400 animate-pulse" />
                          {intl.formatMessage({ id: "zaicode.audit.waveN" }, { ordinal: worker.waveOrdinal })}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10px] text-foreground-subtle">
                        <span>{intl.formatMessage({ id: "zaicode.audit.waveId" })}</span>
                        <span className="font-mono">{worker.waveId}</span>
                      </div>
                      <div className="flex items-center justify-between text-[10px] text-foreground-subtle">
                        <span>{intl.formatMessage({ id: "zaicode.audit.model" })}</span>
                        <span className="font-mono truncate max-w-[120px]">{worker.model}</span>
                      </div>
                    </div>
                    <div className="mt-2 flex items-center justify-between border-t border-border/40 pt-1 text-[10px] text-foreground-subtlest">
                      <span>{intl.formatMessage({ id: "zaicode.audit.elapsed" }, { elapsed: formatZaicodeAuditElapsed(Math.max(0, now - worker.startedAt)) })}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void openZaicodeSession({
                            sessionId: worker.sessionId,
                            title: worker.projectName,
                          })
                        }
                        className="flex items-center gap-0.5 text-blue-400 hover:underline"
                        title={intl.formatMessage({ id: "zaicode.audit.openSessionTitle" })}
                      >
                        <span>{intl.formatMessage({ id: "zaicode.audit.session" })}</span>
                        <ExternalLink className="size-2.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* ================= BATCH MANAGEMENT & CONTROLS ================= */}
        <section
          className="border-b border-border bg-background px-3 py-2.5"
          aria-label={intl.formatMessage({ id: "zaicode.audit.areaBatch" })}
          data-zaicode-batches
        >
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Layers className="size-3.5 text-foreground-subtle" />
              <span className="font-semibold uppercase tracking-wider text-foreground">
                {intl.formatMessage({ id: "zaicode.audit.batchLifecycle" })}
              </span>
              <span className="rounded border border-border bg-surface px-1.5 py-0.2 text-[10px] font-mono text-foreground-subtle">
                {intl.formatMessage({ id: "zaicode.audit.batchCount" }, { count: store.batches.length })}
              </span>
            </div>
            <span className="text-[10px] text-foreground-subtlest">
              {intl.formatMessage({ id: "zaicode.audit.batchControlsHint" })}
            </span>
          </div>

          {store.batches.length === 0 ? (
            <div className="rounded border border-dashed border-border p-2.5 text-center text-foreground-subtlest">
              {intl.formatMessage({ id: "zaicode.audit.noBatches" })}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {store.batches.map((batch) => {
                const batchCampaigns = batch.campaignIds
                  .map((id) => store.campaigns.find((c) => c.campaignId === id))
                  .filter(Boolean);
                const occupiedWorkers = store.activeWorkers.filter((w) =>
                  w.batchId === batch.batchId,
                ).length;

                const admittedCount = batch.stats?.admittedCount ?? batch.projects.filter((p) => p.status === "admitted").length;
                const queuedCount = batch.stats?.queuedCount ?? batchCampaigns.filter((c) => c?.status === "planned").length;
                const runningCount = batch.stats?.runningCount ?? batchCampaigns.filter((c) => c?.status === "running").length;
                const completedCount = batch.stats?.completedCount ?? batchCampaigns.filter((c) => c?.status === "complete").length;
                const blockedCount = batch.stats?.blockedCount ?? batchCampaigns.filter((c) => c?.status === "blocked").length;
                const rejectedCount = batch.stats?.rejectedCount ?? batch.projects.filter((p) => p.status === "rejected").length;

                const isPending = pendingBatchAction?.startsWith(`${batch.batchId}:`);
                const pendingOp = isPending ? pendingBatchAction?.split(":")[1] : null;

                const canPause =
                  !isPending && (batch.status === "running" || batch.status === "admitting");
                const canResume =
                  !isPending &&
                  (batch.status === "paused" ||
                    batch.status === "planned" ||
                    batch.status === "blocked");
                const canStop =
                  !isPending &&
                  batch.status !== "cancelled" &&
                  batch.status !== "complete" &&
                  batch.status !== "stopping" &&
                  batch.status !== "stop_requested";
                const canRetry =
                  !isPending &&
                  batch.status !== "cancelled" &&
                  batch.status !== "stopping" &&
                  batch.status !== "stop_requested" &&
                  (batch.status === "blocked" ||
                    batch.status === "partial" ||
                    batch.status === "stop_partial" ||
                    blockedCount > 0 ||
                    rejectedCount > 0);

                return (
                  <div
                    key={batch.batchId}
                    className="flex flex-col rounded border border-border bg-surface/30 p-2.5 text-[11px]"
                    data-zaicode-batch-card={batch.batchId}
                  >
                    {/* Header Row: ID, Revision, Time, Lifecycle Badge */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 pb-1.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-foreground">
                          {batch.batchId}
                        </span>
                        <span className="text-[10px] text-foreground-subtle">
                          {new Date(batch.createdAt).toLocaleTimeString(uiLocale())}
                        </span>
                        {batch.lifecycleRevision ? (
                          <span className="rounded bg-surface px-1 text-[9px] font-mono text-foreground-subtle border border-border">
                            {intl.formatMessage({ id: "zaicode.audit.rev" }, { revision: batch.lifecycleRevision })}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            "rounded border px-1.5 py-0.5 text-[10px] font-mono uppercase font-medium",
                            batch.status === "running" && "border-blue-600 bg-blue-950/40 text-blue-300 animate-pulse",
                            batch.status === "admitting" && "border-blue-700 bg-blue-950/30 text-blue-300",
                            batch.status === "paused" && "border-yellow-700 bg-yellow-950/30 text-yellow-300",
                            batch.status === "planned" && "border-yellow-700/60 bg-yellow-950/20 text-yellow-300",
                            batch.status === "complete" && "border-green-700 bg-green-950/30 text-green-300",
                            batch.status === "partial" && "border-yellow-600 bg-yellow-950/30 text-yellow-300",
                            batch.status === "blocked" && "border-red-700 bg-red-950/30 text-red-300",
                            batch.status === "stopping" && "border-red-600 bg-red-950/40 text-red-300 animate-pulse",
                            batch.status === "stop_requested" && "border-red-600/60 bg-red-950/30 text-red-300",
                            batch.status === "stop_partial" && "border-orange-700 bg-orange-950/30 text-orange-300",
                            batch.status === "stop_failed" && "border-red-800 bg-red-950/50 text-red-400 font-bold",
                            batch.status === "cancelled" && "border-border text-foreground-subtle",
                          )}
                        >
                          {batch.status}
                        </span>
                      </div>
                    </div>

                    {/* Metadata & Metric Breakdown */}
                    <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7 text-[10px]">
                      <div className="flex flex-col">
                        <span className="text-foreground-subtlest uppercase">{intl.formatMessage({ id: "zaicode.audit.metricProjects" })}</span>
                        <span className="font-mono font-medium text-foreground">
                          {batch.projects.length}
                        </span>
                      </div>
                      <div className="flex flex-col">
                        <span className="text-foreground-subtlest uppercase">{intl.formatMessage({ id: "zaicode.audit.metricAdmitted" })}</span>
                        <span className="font-mono font-medium text-foreground">
                          {admittedCount}
                        </span>
                      </div>
                      <div className="flex flex-col">
                        <span className="text-foreground-subtlest uppercase">{intl.formatMessage({ id: "zaicode.audit.metricWorkers" })}</span>
                        <span className="font-mono font-medium text-blue-300">
                          {occupiedWorkers} / {batch.workerCapacity}
                        </span>
                      </div>
                      <div className="flex flex-col">
                        <span className="text-foreground-subtlest uppercase">{intl.formatMessage({ id: "zaicode.audit.metricRunningQueued" })}</span>
                        <span className="font-mono font-medium text-foreground">
                          {runningCount} / {queuedCount}
                        </span>
                      </div>
                      <div className="flex flex-col">
                        <span className="text-foreground-subtlest uppercase">{intl.formatMessage({ id: "zaicode.audit.metricCompleted" })}</span>
                        <span className="font-mono font-medium text-green-400">
                          {completedCount}
                        </span>
                      </div>
                      <div className="flex flex-col">
                        <span className="text-foreground-subtlest uppercase">{intl.formatMessage({ id: "zaicode.audit.metricBlockedRejected" })}</span>
                        <span
                          className={cn(
                            "font-mono font-medium",
                            blockedCount > 0 || rejectedCount > 0
                              ? "text-red-400 font-bold"
                              : "text-foreground-subtle",
                          )}
                        >
                          {blockedCount} / {rejectedCount}
                        </span>
                      </div>
                      <div className="flex flex-col">
                        <span className="text-foreground-subtlest uppercase">{intl.formatMessage({ id: "zaicode.audit.metricModelPolicy" })}</span>
                        <span className="truncate font-mono text-foreground" title={batch.modelPolicy?.defaultModel ?? intl.formatMessage({ id: "zaicode.audit.modelPolicyDefault" })}>
                          {batch.modelPolicy?.defaultModel || intl.formatMessage({ id: "zaicode.audit.modelPolicyDefault" })}
                        </span>
                      </div>
                    </div>

                    {/* Action Bar */}
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!canPause}
                          onClick={() => void handleBatchPause(batch.batchId)}
                          className="flex items-center gap-1 rounded border border-yellow-700/60 bg-yellow-950/20 px-2 py-0.5 text-[10px] text-yellow-300 hover:bg-yellow-900/30 disabled:opacity-40"
                          title={intl.formatMessage({ id: "zaicode.audit.pauseTitle" })}
                        >
                          <Pause className="size-2.5" />
                          <span>{pendingOp === "pause" ? intl.formatMessage({ id: "zaicode.audit.pausing" }) : intl.formatMessage({ id: "zaicode.audit.pause" })}</span>
                        </button>

                        <button
                          type="button"
                          disabled={!canResume}
                          onClick={() => void handleBatchResume(batch.batchId)}
                          className="flex items-center gap-1 rounded border border-blue-600/60 bg-blue-950/20 px-2 py-0.5 text-[10px] text-blue-300 hover:bg-blue-900/30 disabled:opacity-40"
                          title={intl.formatMessage({ id: "zaicode.audit.resumeTitle" })}
                        >
                          <Play className="size-2.5 fill-current" />
                          <span>{pendingOp === "resume" ? intl.formatMessage({ id: "zaicode.audit.resuming" }) : intl.formatMessage({ id: "zaicode.audit.resume" })}</span>
                        </button>

                        <button
                          type="button"
                          disabled={!canStop}
                          onClick={() => void handleBatchStop(batch.batchId)}
                          className="flex items-center gap-1 rounded border border-red-700/60 bg-red-950/20 px-2 py-0.5 text-[10px] text-red-300 hover:bg-red-900/30 disabled:opacity-40"
                          title={intl.formatMessage({ id: "zaicode.audit.stopTitle" })}
                        >
                          <Square className="size-2.5 fill-current" />
                          <span>{pendingOp === "stop" ? intl.formatMessage({ id: "zaicode.audit.stopping" }) : intl.formatMessage({ id: "zaicode.audit.stop" })}</span>
                        </button>

                        <button
                          type="button"
                          disabled={!canRetry}
                          onClick={() => void handleBatchRetry(batch.batchId)}
                          className="flex items-center gap-1 rounded border border-border bg-surface px-2 py-0.5 text-[10px] text-foreground-subtle hover:bg-hover disabled:opacity-40"
                          title={intl.formatMessage({ id: "zaicode.audit.retryTitle" })}
                        >
                          <RotateCcw className="size-2.5" />
                          <span>{pendingOp === "retry" ? intl.formatMessage({ id: "zaicode.audit.retryingLabel" }) : intl.formatMessage({ id: "zaicode.audit.retry" })}</span>
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          const el = document.querySelector('[data-zaicode-audit-area-d]');
                          el?.scrollIntoView({ behavior: "smooth" });
                        }}
                        className="flex items-center gap-1 text-[10px] text-blue-400 hover:underline"
                        title={intl.formatMessage({ id: "zaicode.audit.openReportsTitle" })}
                      >
                        <FileText className="size-2.5" />
                        <span>{intl.formatMessage({ id: "zaicode.audit.openReports" })}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* ================= AREA C: PROJECT PIPELINE ================= */}
        <section className="px-3 py-2.5" aria-label={intl.formatMessage({ id: "zaicode.audit.areaC" })}>
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <ListChecks className="size-3.5 text-foreground-subtle" />
              <span className="font-semibold uppercase tracking-wider text-foreground">
                {intl.formatMessage({ id: "zaicode.audit.areaCTitle" })}
              </span>
            </div>
            <span className="text-[10px] text-foreground-subtlest">
              {intl.formatMessage({ id: "zaicode.audit.areaCHint" })}
            </span>
          </div>

          <div className="overflow-x-auto rounded border border-border">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead>
                <tr className="border-b border-border bg-surface/70 text-foreground-subtle">
                  <th className="p-2 font-medium">{intl.formatMessage({ id: "zaicode.audit.colProject" })}</th>
                  <th className="p-2 font-medium">{intl.formatMessage({ id: "zaicode.audit.colWave1" })}</th>
                  <th className="p-2 font-medium">{intl.formatMessage({ id: "zaicode.audit.colWave2" })}</th>
                  <th className="p-2 font-medium">{intl.formatMessage({ id: "zaicode.audit.colWave3" })}</th>
                  <th className="p-2 font-medium">{intl.formatMessage({ id: "zaicode.audit.colWorkerModel" })}</th>
                  <th className="p-2 font-medium">{intl.formatMessage({ id: "zaicode.audit.colStatus" })}</th>
                  <th className="p-2 font-medium">{intl.formatMessage({ id: "zaicode.audit.colElapsed" })}</th>
                  <th className="p-2 font-medium text-right">{intl.formatMessage({ id: "zaicode.audit.colActions" })}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {projects.map((project) => {
                  const { state, campaign } = zaicodeAuditProjectState(
                    store.campaigns,
                    project.workspacePath,
                  );
                  const activeWorker = store.activeWorkers.find(
                    (w) => w.projectKey === project.workspaceKey,
                  );
                  const total = campaign ? zaicodeAuditTotalMs(campaign, now) : null;
                  const wave1 = campaign?.waves[0];
                  const wave2 = campaign?.waves[1];
                  const wave3 = campaign?.waves[2];

                  return (
                    <tr
                      key={project.workspacePath}
                      className={cn(
                        "hover:bg-hover/50 transition-colors",
                        project.workspacePath === workspace.workspacePath && "bg-selected/20",
                      )}
                    >
                      {/* Project info */}
                      <td className="p-2 min-w-[140px] max-w-[200px]">
                        <div className="font-medium text-foreground truncate" title={project.projectName}>
                          {project.projectName}
                        </div>
                        <div className="text-[10px] text-foreground-subtlest truncate" title={project.workspacePath}>
                          {project.workspacePath}
                        </div>
                      </td>

                      {/* Wave 1 */}
                      <td className="p-2">
                        {wave1 ? (() => {
                          const isCurrent = campaign?.currentWaveIndex === 0;
                          const isQueued = isCurrent && (campaign?.live?.status === "queued" || campaign?.live?.status === "ready");
                          const isRunning = wave1.status === "running" && !isQueued && (campaign?.live?.status === "running" || activeWorker !== undefined || !campaign?.live);
                          return (
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono",
                                wave1.status === "complete" && "border-green-700 bg-green-950/30 text-green-300",
                                isRunning && "border-blue-600 bg-blue-950/40 text-blue-300 animate-pulse",
                                isQueued && "border-yellow-600/70 bg-yellow-950/30 text-yellow-300",
                                wave1.status === "partial" && "border-yellow-700 bg-yellow-950/30 text-yellow-300",
                                wave1.status === "blocked" && "border-red-700 bg-red-950/30 text-red-300",
                                wave1.status === "pending" && "border-border text-foreground-subtle",
                              )}
                            >
                              <span>{isQueued ? intl.formatMessage({ id: "zaicode.audit.queued" }) : wave1.status}</span>
                              {wave1.findings !== undefined ? <span>({wave1.findings}f)</span> : null}
                            </span>
                          );
                        })() : (
                          <span className="text-foreground-subtlest">—</span>
                        )}
                      </td>

                      {/* Wave 2 */}
                      <td className="p-2">
                        {wave2 ? (() => {
                          const isCurrent = campaign?.currentWaveIndex === 1;
                          const isQueued = isCurrent && (campaign?.live?.status === "queued" || campaign?.live?.status === "ready");
                          const isRunning = wave2.status === "running" && !isQueued && (campaign?.live?.status === "running" || activeWorker !== undefined || !campaign?.live);
                          return (
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono",
                                wave2.status === "complete" && "border-green-700 bg-green-950/30 text-green-300",
                                isRunning && "border-blue-600 bg-blue-950/40 text-blue-300 animate-pulse",
                                isQueued && "border-yellow-600/70 bg-yellow-950/30 text-yellow-300",
                                wave2.status === "partial" && "border-yellow-700 bg-yellow-950/30 text-yellow-300",
                                wave2.status === "blocked" && "border-red-700 bg-red-950/30 text-red-300",
                                wave2.status === "pending" && "border-border text-foreground-subtle",
                              )}
                            >
                              <span>{isQueued ? intl.formatMessage({ id: "zaicode.audit.queued" }) : wave2.status}</span>
                              {wave2.findings !== undefined ? <span>({wave2.findings}f)</span> : null}
                            </span>
                          );
                        })() : (
                          <span className="text-foreground-subtlest">—</span>
                        )}
                      </td>

                      {/* Wave 3 */}
                      <td className="p-2">
                        {wave3 ? (() => {
                          const isCurrent = campaign?.currentWaveIndex === 2;
                          const isQueued = isCurrent && (campaign?.live?.status === "queued" || campaign?.live?.status === "ready");
                          const isRunning = wave3.status === "running" && !isQueued && (campaign?.live?.status === "running" || activeWorker !== undefined || !campaign?.live);
                          return (
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono",
                                wave3.status === "complete" && "border-green-700 bg-green-950/30 text-green-300",
                                isRunning && "border-blue-600 bg-blue-950/40 text-blue-300 animate-pulse",
                                isQueued && "border-yellow-600/70 bg-yellow-950/30 text-yellow-300",
                                wave3.status === "partial" && "border-yellow-700 bg-yellow-950/30 text-yellow-300",
                                wave3.status === "blocked" && "border-red-700 bg-red-950/30 text-red-300",
                                wave3.status === "pending" && "border-border text-foreground-subtle",
                              )}
                            >
                              <span>{isQueued ? intl.formatMessage({ id: "zaicode.audit.queued" }) : wave3.status}</span>
                              {wave3.findings !== undefined ? <span>({wave3.findings}f)</span> : null}
                            </span>
                          );
                        })() : (
                          <span className="text-foreground-subtlest">—</span>
                        )}
                      </td>

                      {/* Worker / Model */}
                      <td className="p-2">
                        {activeWorker ? (
                          <div className="flex flex-col">
                            <span className="font-mono text-blue-300 truncate max-w-[120px]">
                              {activeWorker.workerId}
                            </span>
                            <span className="text-[10px] text-foreground-subtler truncate max-w-[120px]">
                              {activeWorker.model}
                            </span>
                          </div>
                        ) : campaign?.live?.status === "queued" || campaign?.live?.status === "ready" ? (
                          <span className="text-yellow-300/80 font-mono text-[10px]">{intl.formatMessage({ id: "zaicode.audit.queuedSlot" })}</span>
                        ) : state === "planned" ? (
                          <span className="text-yellow-300/80 font-mono text-[10px]">{intl.formatMessage({ id: "zaicode.audit.waitingQueue" })}</span>
                        ) : (
                          <span className="text-foreground-subtlest">—</span>
                        )}
                      </td>

                      {/* Status */}
                      <td className="p-2">
                        {campaign?.status === "running" && (campaign?.live?.status === "queued" || campaign?.live?.status === "ready") ? (
                          <span className="inline-block rounded border border-yellow-600/70 bg-yellow-950/30 px-1.5 py-0.5 text-[10px] font-medium uppercase text-yellow-300">
                            {intl.formatMessage({ id: "zaicode.audit.queuedBadge" })}
                          </span>
                        ) : (
                          <span
                            className={cn(
                              "inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium uppercase",
                              STATE_CLASS[state],
                            )}
                          >
    {intl.formatMessage({ id: STATE_LABEL_ID[state] })}
                          </span>
                        )}
                      </td>

                      {/* Elapsed */}
                      <td className="p-2 font-mono tabular-nums text-foreground-subtle">
                        {total !== null ? formatZaicodeAuditElapsed(total) : "—"}
                      </td>

                      {/* Actions */}
                      <td className="p-2 text-right">
                        <div className="flex items-center justify-end gap-1">
                          {state === "idle" || state === "done" ? (
                            <button
                              type="button"
                              onClick={() => void store.start(audits, project)}
                              className="border border-border bg-surface px-1.5 py-0.5 text-foreground hover:bg-hover"
                              title={intl.formatMessage({ id: "zaicode.audit.startTitle" })}
                            >
                              {intl.formatMessage({ id: "zaicode.audit.start" })}
                            </button>
                          ) : null}
                          {state === "planned" && campaign ? (
                            <button
                              type="button"
                              onClick={() => void store.work(audits, campaign.campaignId)}
                              className="border border-border bg-surface px-1.5 py-0.5 text-foreground hover:bg-hover font-medium"
                              title={intl.formatMessage({ id: "zaicode.audit.workTitle" })}
                            >
                              {intl.formatMessage({ id: "zaicode.audit.dispatch" })}
                            </button>
                          ) : null}
                          {state === "stopped" && campaign ? (
                            <button
                              type="button"
                              onClick={() => void store.retry(audits, campaign.campaignId)}
                              className="border border-yellow-700/60 bg-yellow-950/30 px-1.5 py-0.5 text-yellow-300 hover:bg-hover"
                              title={intl.formatMessage({ id: "zaicode.audit.retryWaveTitle" })}
                            >
                              {intl.formatMessage({ id: "zaicode.audit.retryBtn" })}
                            </button>
                          ) : null}
                          {state === "running" && campaign ? (
                            <button
                              type="button"
                              onClick={() => void store.cancel(audits, campaign.campaignId)}
                              className="border border-red-700/60 bg-red-950/30 px-1.5 py-0.5 text-red-300 hover:bg-hover"
                              title={intl.formatMessage({ id: "zaicode.audit.cancelTitle" })}
                            >
                              {intl.formatMessage({ id: "zaicode.audit.cancel" })}
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        {/* ================= AREA D: CONSOLIDATED RESULTS ================= */}
        <section
          className="border-t border-border bg-surface/20 px-3 py-2.5"
          data-zaicode-audit-area-d aria-label={intl.formatMessage({ id: "zaicode.audit.areaD" })}
        >
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <CheckCircle2 className="size-3.5 text-foreground-subtle" />
              <span className="font-semibold uppercase tracking-wider text-foreground">
                {intl.formatMessage({ id: "zaicode.audit.areaDTitle" })}
              </span>
            </div>
            <span className="text-[10px] text-foreground-subtle">
              {intl.formatMessage({ id: "zaicode.audit.areaDHint" })}
            </span>
          </div>

          {/* Active Campaigns Cards (Detail inspection) */}
          {active.length > 0 ? (
            <div className="mb-4">
              <div className="mb-1 text-[11px] font-medium text-foreground">
                {intl.formatMessage({ id: "zaicode.audit.activeDetail" }, { count: active.length })}
              </div>
              <div className="flex flex-col gap-2">
                {active.map((campaign) => (
                  <ZaicodeAuditCampaignCard
                    key={campaign.campaignId}
                    campaign={campaign}
                    audits={audits}
                    now={now}
                    onWork={(campaignId) => void store.work(audits, campaignId)}
                    onRetry={(campaignId) => void store.retry(audits, campaignId)}
                    onFix={(campaignId) => void runCampaignAction(intl.formatMessage({ id: "zaicode.audit.action.fixWithSaipen" }), () => store.fixWithSaipen(audits, campaignId))}
                    onCancel={(campaignId) => void store.cancel(audits, campaignId)}
                    onArchive={(campaignId) => void store.archive(audits, campaignId)}
                  />
                ))}
              </div>
            </div>
          ) : null}

          {/* Finished Campaigns Cards */}
          {history.length > 0 ? (
            <div>
              <div className="mb-1 text-[11px] font-medium text-foreground">
                {intl.formatMessage({ id: "zaicode.audit.historyCards" }, { count: history.length })}
              </div>
              <div className="flex flex-col gap-2">
                {history.map((campaign) => (
                  <ZaicodeAuditCampaignCard
                    key={campaign.campaignId}
                    campaign={campaign}
                    audits={audits}
                    now={now}
                    onWork={(campaignId) => void store.work(audits, campaignId)}
                    onRetry={(campaignId) => void store.retry(audits, campaignId)}
                    onFix={(campaignId) => void runCampaignAction(intl.formatMessage({ id: "zaicode.audit.action.fixWithSaipen" }), () => store.fixWithSaipen(audits, campaignId))}
                    onCancel={(campaignId) => void store.cancel(audits, campaignId)}
                    onArchive={(campaignId) => void store.archive(audits, campaignId)}
                  />
                ))}
              </div>
            </div>
          ) : active.length === 0 ? (
            <p className="p-3 text-center text-foreground-subtlest border border-dashed border-border rounded">
              {intl.formatMessage({ id: "zaicode.audit.noCampaigns" })}
            </p>
          ) : null}

          {/* AUTO Settings Section */}
          <div className="mt-4 border-t border-border pt-3">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Zap className="size-3 text-foreground-subtle" />
              <span>{intl.formatMessage({ id: "zaicode.audit.autoTitle" })}</span>
            </div>
            <div className="mt-2">
              <ZaicodeAutoSettingsPanel
                audits={audits}
                workspaceKey={workspace.workspaceKey}
                projectName={nameOfPath(workspace.workspacePath)}
              />
            </div>
          </div>

          {/* T-427: the durable parent ABOVE a single Quick3. Same tab on
              purpose -- it drives the campaigns listed above rather than
              introducing a second audit workflow. */}
          <ZaicodeAuditAutopilotPanel services={services} workspace={workspace} />
        </section>
      </div>
    </div>
  );
}
