/**
 * Director controls in the composer strip (SRC: "Director here").
 *
 * Two buttons, no settings dive:
 * - DIRECTOR: toggle supervision for THIS project. When live, the button shows
 *   the live state and a click stops supervision for this project -- a
 *   multi-project campaign is only detached locally (SAIHANDOFF §4), siblings
 *   keep running; a single-project campaign is stopped outright.
 * - AUDIT 1x: one audit + repair round (BOUNDED 1) pinned to this session.
 *   Plain click queues it behind the current turn -- work never stops;
 *   Ctrl+click asks the Host to check the safe boundary now. The queue is the
 *   Host's durable one-shot queue (SAIHANDOFF §3): this chip is only a
 *   projection, so the intent survives reloads, restarts and unmounts.
 *
 * Starts inherit the latest saved Director policy (SAIHANDOFF §6): model,
 * budgets, fallback, custom instructions, project criteria. Both starts pin
 * the composer's session as the executor lane (`executorSessionId`): handoffs
 * land in THIS session, and admission will not re-bind it, because it only
 * fills a null binding.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Radar, ShieldCheck, X } from "lucide-react";
import {
  formatModelPickerValue,
  resolveWorkspaceKey,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorOneshotRecord,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZaicodeComposerPrefs } from "./zaicodeComposerPrefs.js";
import {
  composerDirectorConfig,
  composerDirectorStartMode,
  resolveDirectorComposerClick,
} from "./zaicodeDirectorComposerActions.js";
import { useZaicodeRunningSessions } from "./zaicodeSidebarPrefs.js";
import { newOperationId } from "./director/directorConfig.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * The live Director campaign that holds THIS workspace, plus whether THIS
 * project is actually supervised in it. A campaign is "live" globally; the
 * project can still be detached locally (§4), so the button state is
 * per-project and remains enabled during recoverable waits.
 */
function liveSupervisionCampaign(
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  oneshots: readonly ZaicodeDirectorOneshotRecord[],
  workspaceKey: string,
): { campaign: ZaicodeAuditAutopilotCampaign; projectSupervised: boolean } | null {
  for (const campaign of campaigns) {
    if (!campaign.directorConfig?.enabled || campaign.directorOneshotId ||
      campaign.state === "STOPPED" || campaign.state === "NO_PROGRESS" || campaign.missionPolicy?.revokedAt ||
      oneshots.some((record) => record.campaignId === campaign.autopilotId && !record.absorbedBy)) continue;
    const project = campaign.projects.find((entry) => entry.workspaceKey === workspaceKey);
    if (!project || project.state === "STOPPED" || project.state === "NO_PROGRESS") continue;
    const configured = campaign.directorConfig.projects.some((entry) => entry.workspaceKey === workspaceKey && entry.watching);
    if (!configured) continue;
    const projectSupervised = project.autopilotEnabled !== false;
    return { campaign, projectSupervised };
  }
  return null;
}

function budgetSummary(campaign: ZaicodeAuditAutopilotCampaign | null, fmt?: (id: string, values?: Record<string, string | number>) => string): string {
  const config = campaign?.directorConfig;
  if (!config) return fmt ? fmt("zaicode.directorChip.budgetDefaultPolicy") : "default policy";
  const parts: string[] = [];
  parts.push(config.mode === "UNTIL_CLEAN" ? "UNTIL_CLEAN" : `BOUNDED ${config.budgets.maxIterations ?? "?"}`);
  if (config.budgets.unlimitedModelCalls) parts.push(fmt ? fmt("zaicode.directorChip.budgetUnlimitedCalls") : "unlimited calls");
  else if (config.budgets.maxModelCalls !== null && config.budgets.maxModelCalls !== undefined) parts.push(fmt ? fmt("zaicode.directorChip.budgetCalls", { count: config.budgets.maxModelCalls }) : `${config.budgets.maxModelCalls} calls`);
  if (config.budgets.costCeiling !== null && config.budgets.costCeiling !== undefined) parts.push(fmt ? fmt("zaicode.directorChip.budgetCeiling", { value: config.budgets.costCeiling }) : `ceiling ${config.budgets.costCeiling}`);
  return parts.join(", ") || (fmt ? fmt("zaicode.directorChip.budgetNoneRecorded") : "no budget limits recorded");
}

export function ZaicodeDirectorComposerChip({
  workspacePath,
  workspaceIdentity,
  sessionId,
  disabled,
  className,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId?: string | null;
  disabled: boolean;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const show = useZaicodeComposerPrefs((state) => state.showDirectorControls);
  const accessor = useServices();
  const { settings, update: updateSettings } = useSettings();
  const autopilots = accessor.zaicodeAuditAutopilotService ?? null;
  const workspaceKey = useMemo(
    () => resolveWorkspaceKey({ workspacePath, workspaceIdentity }),
    [workspacePath, workspaceIdentity],
  );
  const projectName = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? workspacePath;
  const [campaigns, setCampaigns] = useState<ZaicodeAuditAutopilotCampaign[]>([]);
  const [oneshots, setOneshots] = useState<ZaicodeDirectorOneshotRecord[]>([]);
  const [defaultModelId, setDefaultModelId] = useState("");
  const starting = useRef(false);

  // Live campaign list: load once, then follow the Host's durable-write signal
  // (coalesced, exactly like the AI Director page).
  useEffect(() => {
    if (!autopilots || !show) return;
    let disposed = false;
    let scheduled: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const [list, queuedOneshots] = await Promise.allSettled([
          autopilots.list(),
          autopilots.listDirectorOneshots?.() ?? Promise.resolve([]),
        ]);
        if (!disposed) {
          if (list.status === "fulfilled") setCampaigns(list.value);
          if (queuedOneshots.status === "fulfilled") setOneshots(queuedOneshots.value);
        }
      } catch {
        /* the strip stays functional: the buttons re-read on the next change */
      }
    };
    void load();
    void accessor.modelSelectionService
      .getView()
      .then((view) => {
        const preferred = view.preferredSelection;
        if (!disposed && preferred) setDefaultModelId(formatModelPickerValue(preferred));
      })
      .catch(() => undefined);
    const disposable = autopilots.onDidChange?.(() => {
      if (scheduled !== null || disposed) return;
      scheduled = setTimeout(() => {
        scheduled = null;
        void load();
      }, 120);
    });
    return () => {
      disposed = true;
      if (scheduled !== null) clearTimeout(scheduled);
      disposable?.dispose();
    };
  }, [accessor.modelSelectionService, autopilots, show]);

  const live = useMemo(() => liveSupervisionCampaign(campaigns, oneshots, workspaceKey), [campaigns, oneshots, workspaceKey]);
  const liveCampaign = live?.campaign ?? null;
  const projectSupervised = live?.projectSupervised ?? false;
  // §6: the composer inherits the operator's last saved Director policy.
  const savedConfig = settings?.zaicodeDirectorPreferences ?? null;
  const sessionWorking = useZaicodeRunningSessions((state) =>
    sessionId ? state.sessions.some((session) => session.sessionId === sessionId) : false,
  );
  // §3: the chip renders the HOST's durable queue, not a renderer store.
  const queuedForThisSession = oneshots.find(
    (record) =>
      record.workspaceKey === workspaceKey &&
      (record.executorSessionId ?? null) === (sessionId ?? null) &&
      (record.state === "QUEUED" || record.state === "ADMISSION_PENDING"),
  );

  const startCampaign = useCallback(
    async () => {
      if (!autopilots || starting.current) return false;
      if (!defaultModelId && !savedConfig?.modelId && !savedConfig?.modelPolicy.projectModelIds[workspaceKey]) {
        toast(fmt("zaicode.directorChip.modelUnavailableToast"), { variant: "warning" });
        return false;
      }
      const modelId = defaultModelId || savedConfig?.modelId || "";
      starting.current = true;
      try {
        const directorConfig = composerDirectorConfig(
          "supervision",
          modelId,
          { workspaceKey, workspacePath, projectName },
          savedConfig,
        );
        const startMode = composerDirectorStartMode(directorConfig);
        if (!savedConfig) await updateSettings({ zaicodeDirectorPreferences: directorConfig });
        await autopilots.start({
          operatorActionId: newOperationId(),
          mode: startMode.mode,
          maxIterations: startMode.maxIterations,
          directorConfig,
          projects: [
            {
              workspaceKey,
              workspacePath,
              projectName,
              ...(sessionId ? { executorSessionId: sessionId } : {}),
            },
          ],
        });
        toast(fmt("zaicode.directorChip.supervisionOnToast", { mode: directorConfig.mode }), { variant: "info" });
        return true;
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
        return false;
      } finally {
        starting.current = false;
      }
    },
    [autopilots, defaultModelId, fmt, projectName, savedConfig, sessionId, updateSettings, workspaceKey, workspacePath],
  );
  if (!show || !autopilots) return null;

  const onSupervisionClick = () => {
    if (disabled) return;
    const decision = resolveDirectorComposerClick({
      button: "supervision",
      supervisionLive: projectSupervised,
      sessionWorking,
      ctrlKey: false,
    });
    if (liveCampaign) {
      const enabled = decision.action === "start-supervision";
      void autopilots
        .setProjectAutopilotEnabled(
          workspaceKey,
          workspacePath,
          projectName,
          enabled,
          newOperationId(),
          liveCampaign.autopilotId,
        )
        .then(() =>
          toast(fmt(enabled ? "zaicode.directorChip.supervisionRestoredToast" : "zaicode.directorChip.supervisionDetachedToast")),
        )
        .catch((error: unknown) =>
          toast(error instanceof Error ? error.message : String(error), { variant: "warning" }),
        );
      return;
    }
    void startCampaign();
  };

  const onOneshotClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const decision = resolveDirectorComposerClick({
      button: "oneshot",
      supervisionLive: projectSupervised,
      sessionWorking,
      ctrlKey: event.ctrlKey || event.metaKey,
    });
    const enqueue = autopilots.enqueueDirectorOneshot?.bind(autopilots);
    if (!enqueue) {
      toast(fmt("zaicode.directorChip.noQueueToast"), { variant: "warning" });
      return;
    }
    void (async () => {
      try {
        const record = await enqueue({
          operatorActionId: newOperationId(),
          workspaceKey,
          workspacePath,
          projectName,
          executorSessionId: sessionId ?? null,
          executionMode: decision.action === "queue-oneshot" ? "AFTER_TURN" : "IMMEDIATE",
        });
        if (decision.action === "queue-oneshot") {
          toast(fmt("zaicode.directorChip.queuedEndOfTurnToast"));
          return;
        }
        const admitted = await autopilots.admitDirectorOneshots?.({ immediateRecordId: record.id });
        toast(
          fmt(admitted && admitted.admitted > 0 ? "zaicode.directorChip.auditAdmittedToast" : "zaicode.directorChip.auditQueuedBoundaryToast"),
        );
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
      }
    })();
  };

  const cancelQueuedAudit = () => {
    if (!queuedForThisSession) return;
    void autopilots.cancelDirectorOneshot?.(queuedForThisSession.id)
      .then((result) => toast(result.cancelled ? fmt("zaicode.directorChip.auditCancelledToast") : result.reason))
      .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), { variant: "warning" }));
  };

  const effectiveModel = savedConfig?.modelId || defaultModelId;
  const supervisionTitle = projectSupervised
    ? fmt("zaicode.directorChip.detachTitle")
    : fmt("zaicode.directorChip.turnOnTitle", {
        mode: savedConfig ? savedConfig.mode : fmt("zaicode.directorChip.defaultCallLimit"),
      }) + (effectiveModel ? fmt("zaicode.directorChip.modelSuffix", { model: effectiveModel }) : "");

  return (
    <span
      className={cn("flex shrink-0 items-center gap-1", className)}
      data-zaicode-director-chip
    >
      <button
        type="button"
        className={cn(
          "flex items-center gap-1 border px-1.5 py-0.5 text-ui-xs",
          projectSupervised
            ? "border-[var(--zaicode-highlight,var(--color-success))] text-[var(--zaicode-highlight,var(--color-success))]"
            : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
        )}
        title={supervisionTitle}
        aria-pressed={projectSupervised}
        disabled={disabled}
        onClick={onSupervisionClick}
        data-zaicode-director-toggle
      >
        <Radar className="size-3.5" />
        {fmt("zaicode.directorChip.word")}{projectSupervised ? " ●" : ""}
      </button>
      <button
        type="button"
        className={cn(
          "flex items-center gap-1 border border-border px-1.5 py-0.5 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground",
          queuedForThisSession && "text-[var(--zaicode-highlight,var(--color-warning))]",
        )}
        title={`${fmt("zaicode.directorChip.oneshotTitleBase")}${
          liveCampaign ? fmt("zaicode.directorChip.oneshotTitleLive", { policy: budgetSummary(liveCampaign, fmt) }) : ""
        }${fmt("zaicode.directorChip.oneshotTitleSuffix")}`}
        disabled={disabled}
        onClick={onOneshotClick}
        data-zaicode-director-oneshot
      >
        <ShieldCheck className="size-3.5" />
        {fmt("zaicode.directorChip.oneshotWord")}{queuedForThisSession ? " ⏳" : ""}
      </button>
      {queuedForThisSession && (
        <button
          type="button"
          className="shrink-0 border border-border p-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
          title={fmt("zaicode.directorChip.cancelAuditTitle")}
          aria-label={fmt("zaicode.directorChip.cancelAuditTitle")}
          onClick={cancelQueuedAudit}
        >
          <X className="size-3.5" />
        </button>
      )}
    </span>
  );
}
