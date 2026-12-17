/** AI Director controls and reports backed by the durable A3 Quick3 service. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DesktopCommandIds } from "@zcode/shared";
import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditCampaign,
  ZaicodeDirectorConcurrencyMode,
  ZaicodeDirectorConfig,
} from "@zcode/shared";
import {
  ZAICODE_DIRECTOR_DEFAULT_POLICY_TEXT,
  ZAICODE_DIRECTOR_SAFETY_CONTRACT,
  applyDirectorConcurrencyPolicy,
  clampDirectorMaxConcurrency,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { isZaicodeProductMode } from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { aiDirectorStrings } from "../../i18n/aiDirectorStrings.js";
import { directorShownLifecycle, zaicodeAuditAutopilotIsLive } from "../zaicodeAuditAutopilotView.js";
import { readZaicodeKnownProjects, type ZaicodeKnownProject } from "../zaicodeScheduler.js";
import { DirectorConcurrencyPicker } from "./DirectorConcurrencyPicker.js";
import { ZaicodeAIDirectorDashboard } from "./ZaicodeAIDirectorDashboard.js";
import {
  buildDirectorConfig,
  directorModelChoiceId,
  directorModelOptions,
  modelChoicesFrom,
  newOperationId,
  projectChoicesFrom,
  restoreConfig,
  validateDirectorBudgets,
  validateDirectorConcurrencyInput,
  withDirectorModels,
  type CampaignAction,
  type DirectorModelChoice,
} from "./directorConfig.js";

export interface DirectorPanelProps {
  workspace: { workspaceKey: string; workspacePath: string };
  onClose?: () => void;
  /**
   * T-647 / SAIHANDOFF-33 §15: an explicit successful-start event. The console
   * switches to LIVE here -- never on a live refresh, which must not override
   * the tab the operator chose.
   */
  onStarted?: (autopilotId: string) => void;
}

/** The view reads durable host state; action buttons call the existing A3 owner. */
export function ZaicodeAIDirectorPage({ workspace, onClose, onStarted }: DirectorPanelProps) {
  const accessor = useServices();
  const { settings, loading: settingsLoading, update: updateSettings } = useSettings();
  const autopilots = accessor.zaicodeAuditAutopilotService ?? null;
  const audits = accessor.zaicodeAuditService ?? null;
  const modelSelection = accessor.modelSelectionService;
  const { locale, intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const strings = aiDirectorStrings(locale);

  const [campaigns, setCampaigns] = useState<ZaicodeAuditAutopilotCampaign[]>([]);
  const [auditCampaigns, setAuditCampaigns] = useState<ZaicodeAuditCampaign[]>([]);
  const [knownProjects, setKnownProjects] = useState<ZaicodeKnownProject[]>([]);
  const [models, setModels] = useState<DirectorModelChoice[]>([]);
  const [defaultModelId, setDefaultModelId] = useState("");
  const [selected, setSelected] = useState<Record<string, boolean>>({ [workspace.workspaceKey]: true });
  const [projectModels, setProjectModels] = useState<Record<string, string>>({});
  const [criteria, setCriteria] = useState<Record<string, string>>({});
  const [modelId, setModelId] = useState("");
  const [fallbackAllowed, setFallbackAllowed] = useState(false);
  const [fallbackModelId, setFallbackModelId] = useState("");
  const [customPolicy, setCustomPolicy] = useState(false);
  const [customPrompt, setCustomPrompt] = useState("");
  const [mode, setMode] = useState<ZaicodeDirectorConfig["mode"]>("UNTIL_CLEAN");
  const [maxIterations, setMaxIterations] = useState("3");
  const [concurrencyMode, setConcurrencyMode] = useState<ZaicodeDirectorConcurrencyMode>("unlimited");
  const [maxConcurrency, setMaxConcurrency] = useState("4");
  const [maxModelCalls, setMaxModelCalls] = useState("");
  const [unlimitedModelCalls, setUnlimitedModelCalls] = useState(true);
  const [costCeiling, setCostCeiling] = useState("");
  const [onGoalVerifiedComplete, setOnGoalVerifiedComplete] = useState(true);
  const [onTicketCompleted, setOnTicketCompleted] = useState(true);
  const [onExecutorHandback, setOnExecutorHandback] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);
  const hydrated = useRef(false);
  const refreshSeq = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    setError(null);
    setKnownProjects(readZaicodeKnownProjects());
    const [campaignResult, auditResult, modelResult] = await Promise.allSettled([
      autopilots ? autopilots.list() : Promise.resolve([]),
      audits ? audits.getState() : Promise.resolve(null),
      modelSelection.getView(),
    ]);
    // Ignore stale results from an earlier overlapping refresh (SAIHANDOFF-11 §10).
    if (seq !== refreshSeq.current) return;
    const failures: string[] = [];
    if (campaignResult.status === "fulfilled") setCampaigns(campaignResult.value);
    else failures.push(intl.formatMessage({ id: "zaicode.director.page.campaignStateFailed" }, { reason: campaignResult.reason instanceof Error ? campaignResult.reason.message : String(campaignResult.reason) }));
    if (auditResult.status === "fulfilled") setAuditCampaigns(auditResult.value?.campaigns ?? []);
    else failures.push(intl.formatMessage({ id: "zaicode.director.page.auditStateFailed" }, { reason: auditResult.reason instanceof Error ? auditResult.reason.message : String(auditResult.reason) }));
    if (modelResult.status === "fulfilled") {
      setModels(modelChoicesFrom(modelResult.value));
      const preferred = modelResult.value.preferredSelection;
      setDefaultModelId(preferred ? `${preferred.providerId}/${preferred.modelId}` : "");
    } else failures.push(intl.formatMessage({ id: "zaicode.director.page.modelRegistryFailed" }, { reason: modelResult.reason instanceof Error ? modelResult.reason.message : String(modelResult.reason) }));
    setError(failures.length ? failures.join(" ") : null);
    setLoaded(true);
    setLastRefreshedAt(new Date().toISOString());
    setRefreshing(false);
  }, [audits, autopilots, modelSelection, intl]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live dashboard: the Host fires onDidChange only after a durable campaign
  // write. No renderer timer, no repeated full-store reads on an idle tick.
  useEffect(() => {
    if (!autopilots?.onDidChange) return;
    // Coalesce a burst of campaign writes into one snapshot read so a burst of
    // findings cannot produce a burst of full-store refreshes or sidebar jitter.
    let scheduled: ReturnType<typeof setTimeout> | null = null;
    const disposable = autopilots.onDidChange(() => {
      if (scheduled !== null) return;
      scheduled = setTimeout(() => {
        scheduled = null;
        void refresh();
      }, 120);
    });
    return () => {
      if (scheduled !== null) clearTimeout(scheduled);
      disposable.dispose();
    };
  }, [autopilots, refresh]);

  useEffect(() => {
    if (!loaded || settingsLoading || hydrated.current) return;
    if (settings?.zaicodeDirectorPreferences) {
      const restored = restoreConfig(settings.zaicodeDirectorPreferences);
      setSelected(restored.selected);
      setProjectModels(restored.projectModels);
      setCriteria(restored.criteria);
      setMode(restored.mode);
      setMaxIterations(restored.maxIterations);
      setConcurrencyMode(restored.concurrencyMode);
      setMaxConcurrency(restored.maxConcurrency);
      setMaxModelCalls(restored.maxModelCalls);
      setUnlimitedModelCalls(restored.unlimitedModelCalls);
      setCostCeiling(restored.costCeiling);
      setOnGoalVerifiedComplete(restored.onGoalVerifiedComplete);
      setOnTicketCompleted(restored.onTicketCompleted);
      setOnExecutorHandback(restored.onExecutorHandback);
      setModelId(restored.modelId);
      setFallbackAllowed(restored.fallbackAllowed);
      setFallbackModelId(restored.fallbackModelId);
      setCustomPolicy(restored.customPolicy);
      setCustomPrompt(restored.customPrompt);
    }
    hydrated.current = true;
  }, [loaded, settings, settingsLoading]);

  const projectChoices = useMemo(
    () => projectChoicesFrom(knownProjects, campaigns, workspace),
    [campaigns, knownProjects, workspace],
  );
  const selectedProjects = projectChoices.filter((project) => selected[project.workspaceKey]);
  const directorCampaigns = campaigns
    .filter((campaign) => campaign.directorConfig)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const activeCampaigns = directorCampaigns.filter(zaicodeAuditAutopilotIsLive);
  const stoppableCampaigns = directorCampaigns.filter((c) => zaicodeAuditAutopilotIsLive(c) || c.state === "BLOCKED" || c.state === "NO_PROGRESS");
  const activeWorkspaceKeys = new Set(activeCampaigns.flatMap((campaign) => campaign.projects.map((project) => project.workspaceKey)));
  const conflictingProjects = selectedProjects.filter((project) => activeWorkspaceKeys.has(project.workspaceKey));
  const latestCampaign = directorCampaigns[0] ?? null;
  const auditById = useMemo(
    () => new Map(auditCampaigns.map((campaign) => [campaign.campaignId, campaign])),
    [auditCampaigns],
  );
  const sameAsDefault = Boolean(modelId && defaultModelId && directorModelChoiceId(models, modelId) === defaultModelId);

  // A picked model is remembered at once. It used to be written only by a Start or by a
  // Save whose projects matched a live campaign, so leaving the page lost it. A running
  // campaign still keeps its own model until "save for the next iteration".
  const rememberModels = async (picked: Partial<{ modelId: string; projectModels: Record<string, string>; fallbackAllowed: boolean; fallbackModelId: string }>) => {
    const chosen = { modelId, projectModels, fallbackAllowed, fallbackModelId, ...picked };
    setModelId(chosen.modelId);
    setProjectModels(chosen.projectModels);
    setFallbackAllowed(chosen.fallbackAllowed);
    setFallbackModelId(chosen.fallbackModelId);
    const saved = settings?.zaicodeDirectorPreferences;
    const form = { mode, maxIterations, concurrencyMode, maxConcurrency, maxModelCalls, unlimitedModelCalls, costCeiling, customPolicy, customPrompt };
    // Without a saved policy the whole form becomes one, so it has to be valid first.
    if (!saved && validateDirectorBudgets(form)) return;
    try {
      await updateSettings({
        zaicodeDirectorPreferences: saved
          ? withDirectorModels(saved, chosen)
          : buildDirectorConfig(selectedProjects, { ...form, criteria, onGoalVerifiedComplete, onTicketCompleted, onExecutorHandback, ...chosen }),
      });
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    }
  };

  const start = async () => {
    if (!autopilots || !modelId || selectedProjects.length === 0) return;
    const validationError = validateDirectorBudgets({ mode, maxIterations, concurrencyMode, maxConcurrency, maxModelCalls, unlimitedModelCalls, costCeiling, customPolicy, customPrompt });
    if (validationError) { setError(intl.formatMessage({ id: validationError })); return; }
    if (conflictingProjects.length > 0) { setError(strings.projectConflict); return; }
    const boundedCount = Number(maxIterations.trim());
    setBusy("start");
    setError(null);
    setNotice(null);
    const projects = selectedProjects.map((project) => ({ ...project }));
    const directorConfig = buildDirectorConfig(projects, {
      modelId, mode, maxIterations, concurrencyMode, maxConcurrency, maxModelCalls, unlimitedModelCalls, costCeiling, projectModels, criteria,
      onGoalVerifiedComplete, onTicketCompleted, onExecutorHandback,
      fallbackAllowed, fallbackModelId, customPolicy, customPrompt,
    });
    try {
      const started = await autopilots.start({
        operatorActionId: newOperationId(),
        mode,
        maxIterations: mode === "BOUNDED" ? boundedCount : null,
        projects,
        directorConfig,
      });
      await updateSettings({ zaicodeDirectorPreferences: directorConfig });
      hydrated.current = false;
      await refresh();
      hydrated.current = true;
      // Only a real, Host-admitted Start navigates the console. A refresh or a
      // campaign list update never moves the operator off their chosen tab.
      if (started?.autopilotId) onStarted?.(started.autopilotId);
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setBusy(null);
    }
  };

  const saveForNextIteration = async () => {
    // SAIHANDOFF XXVII §3: concurrency is ONE global policy. It applies to
    // every eligible campaign whatever its project set is, before any
    // form-scoped setting is considered, and it needs no selected model.
    if (!autopilots) return;
    const concurrencyError = validateDirectorConcurrencyInput(concurrencyMode, maxConcurrency);
    if (concurrencyError) { setError(intl.formatMessage({ id: concurrencyError })); return; }
    const policy = { concurrencyMode, maxConcurrency: clampDirectorMaxConcurrency(maxConcurrency) };
    setBusy("director:concurrency");
    setError(null);
    setNotice(null);
    try {
      await autopilots.updateConcurrencyPolicy(policy);
      const saved = settings?.zaicodeDirectorPreferences;
      if (saved) {
        await updateSettings({ zaicodeDirectorPreferences: applyDirectorConcurrencyPolicy(saved, policy) });
      }
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
      setBusy(null);
      return;
    }
    await refresh();
    const boundedCount = Number(maxIterations.trim());
    const validationError = validateDirectorBudgets({ mode, maxIterations, concurrencyMode, maxConcurrency, maxModelCalls, unlimitedModelCalls, costCeiling, customPolicy, customPrompt });
    if (validationError) { setError(intl.formatMessage({ id: validationError })); setBusy(null); return; }
    // A concurrency-only save above already succeeded; the operator may not have
    // chosen a model in this form, and that must not undo or refuse it.
    if (!modelId) { setNotice(strings.savedNextIteration); setBusy(null); return; }
    const selectedKeys = selectedProjects.map((p) => p.workspaceKey).sort().join("\n");
    const campaigns = activeCampaigns.filter(
      (campaign) => campaign.projects.map((p) => p.workspaceKey).sort().join("\n") === selectedKeys,
    );
    if (campaigns.length === 0) { setError(strings.projectsMustMatch); setBusy(null); return; }
    for (const campaign of campaigns) {
      if (mode !== campaign.mode || (mode === "BOUNDED" && boundedCount !== campaign.maxIterations)) { setError(strings.fixedCampaignSettings); setBusy(null); return; }
    }
    setBusy(`${campaigns[0]!.autopilotId}:save`);
    setError(null);
    setNotice(null);
    try {
      let applied: ZaicodeDirectorConfig | null = null;
      for (const campaign of campaigns) {
        const campaignProjects = campaign.projects.map(({ workspaceKey, workspacePath, projectName }) => ({ workspaceKey, workspacePath, projectName }));
        const config = buildDirectorConfig(campaignProjects, {
          modelId, mode, maxIterations, concurrencyMode, maxConcurrency, maxModelCalls, unlimitedModelCalls, costCeiling, projectModels, criteria,
          onGoalVerifiedComplete, onTicketCompleted, onExecutorHandback,
          fallbackAllowed, fallbackModelId, customPolicy, customPrompt,
        });
        const updated = await autopilots.updateDirectorConfig(campaign.autopilotId, config);
        if (!updated) throw new Error(strings.saveFailed);
        applied = config;
      }
      if (applied) await updateSettings({ zaicodeDirectorPreferences: applied });
      setNotice(strings.savedNextIteration);
      await refresh();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(null);
    }
  };

  const control = async (campaign: ZaicodeAuditAutopilotCampaign, action: CampaignAction) => {
    if (!autopilots) return;
    const key = `${campaign.autopilotId}:${action}`;
    setBusy(key);
    setError(null);
    try {
      if (action === "pause") await autopilots.pause(campaign.autopilotId);
      else if (action === "resume") await autopilots.resume(campaign.autopilotId);
      else if (action === "archive") await autopilots.archive?.(campaign.autopilotId);
      else await autopilots.stop(campaign.autopilotId, "AI Director operator Stop");
      await refresh();
    } catch (controlError) {
      setError(controlError instanceof Error ? controlError.message : String(controlError));
    } finally {
      setBusy(null);
    }
  };

  const archiveFinished = async () => {
    if (!autopilots?.archiveFinished) return;
    setBusy("archive-finished"); setError(null);
    try { await autopilots.archiveFinished(); await refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(null); }
  };

  const turnOff = async () => {
    if (!autopilots || stoppableCampaigns.length === 0) return;
    setBusy("off"); setError(null);
    try {
      for (const campaign of stoppableCampaigns) await autopilots.stop(campaign.autopilotId, "AI Director campaigns stopped by operator");
      await refresh();
    } catch (stopError) { setError(stopError instanceof Error ? stopError.message : String(stopError)); }
    finally { setBusy(null); }
  };

  // Handoff 33 (§2/§7): one authoritative effective supervision state per project
  // across settings, composer, sidebar and Live Console. Toggling a live-supervised
  // project OFF detaches it in the Host immediately instead of only editing form state.
  const liveProjectCampaign = useCallback(
    (workspaceKey: string) =>
      activeCampaigns.find((campaign) =>
        campaign.projects.some(
          (entry) =>
            entry.workspaceKey === workspaceKey &&
            entry.state !== "STOPPED" &&
            entry.autopilotEnabled !== false,
        ),
      ) ?? null,
    [activeCampaigns],
  );

  const toggleProjectLiveSupervision = useCallback(
    async (
      project: { workspaceKey: string; workspacePath: string; projectName: string },
      nextEnabled: boolean,
    ) => {
      if (!autopilots) return;
      const live = liveProjectCampaign(project.workspaceKey);
      if (!nextEnabled && live) {
        setBusy(`project:${project.workspaceKey}`);
        setError(null);
        setNotice(null);
        try {
          await autopilots.setProjectAutopilotEnabled(
            project.workspaceKey,
            project.workspacePath,
            project.projectName,
            false,
            newOperationId(),
            live.autopilotId,
          );
          setSelected((current) => ({ ...current, [project.workspaceKey]: false }));
          setNotice(intl.formatMessage({ id: "zaicode.director.page.supervisionOff" }, { project: project.projectName }));
          await refresh();
        } catch (toggleError) {
          setError(toggleError instanceof Error ? toggleError.message : String(toggleError));
        } finally {
          setBusy(null);
        }
        return;
      }
      setSelected((current) => ({ ...current, [project.workspaceKey]: nextEnabled }));
    },
    [autopilots, liveProjectCampaign, refresh],
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-auto bg-background p-3 text-foreground" data-testid="ai-director-panel">
      <header className="flex items-center justify-between gap-2 border-b border-border pb-2">
        <div>
          <h1 className="text-ui-sm font-semibold">{strings.title}</h1>
          <p className="text-ui-xs text-foreground-subtlest">{strings.subtitle}</p>
        </div>
        <div className="flex items-center gap-1">
          {/* SAIHANDOFF-5 §18: inside the product this page is already the
              embedded workspace's SETTINGS pane -- the tab bar is right above
              it, so a second "Live console" window has no job here. The legacy
              desktop command remains available only where there is no embedded
              workspace to switch (the standalone console window itself). */}
          {isZaicodeProductMode() ? null : (
            <Button className="rounded-none" size="sm" variant="secondary" data-testid="ai-director-open-live-console" onClick={() => {
              const bridge = (window as unknown as {
                zcode?: { executeDesktopCommand?: (id: string) => void };
              }).zcode;
              bridge?.executeDesktopCommand?.(DesktopCommandIds.OpenDirectorLiveConsole);
            }}>
              {intl.formatMessage({ id: "zaicode.director.page.liveConsole" })}
            </Button>
          )}
          <Button className="rounded-none" size="sm" variant="secondary" onClick={() => void refresh()} disabled={refreshing} data-testid="ai-director-refresh">
            {refreshing ? "..." : strings.refresh}
          </Button>
          {onClose ? <Button className="rounded-none" size="sm" variant="ghost" onClick={onClose}>{intl.formatMessage({ id: "zaicode.director.page.close" })}</Button> : null}
        </div>
      </header>

      {error ? <p role="alert" className="border border-border bg-surface p-2 text-ui-xs">{error}</p> : null}
      {notice ? <p role="status" className="border border-border bg-surface p-2 text-ui-xs">{notice}</p> : null}
      {!autopilots ? <p className="border border-border bg-surface p-2 text-ui-xs">{strings.hostUnavailable}</p> : null}

      <section className="border border-border bg-surface p-2" data-testid="ai-director-controls">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-ui-sm font-medium">{strings.status}</h2>
          <span data-testid="ai-director-state" aria-live="polite">
            {latestCampaign?.state ?? (loaded ? strings.off : "...")}
          </span>
        </div>
        <p className="mb-2 text-ui-xs text-foreground-subtlest">{strings.quick3Notice}</p>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          <label className="grid gap-1 text-ui-xs">
            <span>{strings.model}</span>
            <select className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1" value={directorModelChoiceId(models, modelId)} onChange={(event) => void rememberModels({ modelId: event.target.value })} disabled={models.length === 0} data-testid="ai-director-model">
              <option value="">{strings.noModel}</option>
              {directorModelOptions(models, modelId).map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-ui-xs">
            <span>{strings.mode}</span>
            <select className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1" value={mode} onChange={(event) => setMode(event.target.value as ZaicodeDirectorConfig["mode"])}>
              <option value="UNTIL_CLEAN">{strings.untilClean}</option>
              <option value="BOUNDED">{strings.bounded}</option>
            </select>
          </label>
          {mode === "BOUNDED" ? (
            <label className="grid gap-1 text-ui-xs">
              <span>{strings.maxIterations}</span>
              <input className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1" inputMode="numeric" value={maxIterations} onChange={(event) => setMaxIterations(event.target.value)} />
            </label>
          ) : null}
          <DirectorConcurrencyPicker
            label={strings.maxConcurrency}
            mode={concurrencyMode}
            limit={maxConcurrency}
            onChangeMode={setConcurrencyMode}
            onChangeLimit={setMaxConcurrency}
            labels={{
              unlimited: strings.concurrencyUnlimited,
              adaptive: strings.concurrencyAdaptive,
              custom: strings.concurrencyCustomLimit,
            }}
          />
          <label className="grid gap-1 text-ui-xs">
            <span>{strings.maxModelCalls}</span>
            <input className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1" inputMode="numeric" placeholder={unlimitedModelCalls && mode === "UNTIL_CLEAN" ? intl.formatMessage({ id: "zaicode.director.page.unlimitedPlaceholder" }) : intl.formatMessage({ id: "zaicode.director.page.maxCallsPlaceholder" })} value={maxModelCalls} disabled={unlimitedModelCalls && mode === "UNTIL_CLEAN"} onChange={(event) => setMaxModelCalls(event.target.value)} data-testid="ai-director-max-model-calls" />
          </label>
          {mode === "UNTIL_CLEAN" ? (
            <label className="flex min-h-6 items-center gap-2 text-ui-xs">
              <input type="checkbox" checked={unlimitedModelCalls} onChange={(event) => setUnlimitedModelCalls(event.target.checked)} data-testid="ai-director-unlimited-calls" />
              <span>{strings.unlimitedModelCalls}</span>
            </label>
          ) : null}
          <label className="grid gap-1 text-ui-xs">
            <span>{strings.costCeiling}</span>
            <input className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1" inputMode="decimal" placeholder={intl.formatMessage({ id: "zaicode.director.page.nonePlaceholder" })} value={costCeiling} onChange={(event) => setCostCeiling(event.target.value)} data-testid="ai-director-cost-ceiling" />
          </label>
          {sameAsDefault ? <p className="self-end text-ui-xs" role="status">{strings.sameModel}</p> : null}
          <label className="flex min-h-6 items-center gap-2 text-ui-xs">
            <input type="checkbox" checked={fallbackAllowed} onChange={(event) => void rememberModels({ fallbackAllowed: event.target.checked })} />
            <span>{fallbackAllowed ? strings.fallbackOn : strings.fallbackOff}</span>
          </label>
          <label className="flex min-h-6 items-center gap-2 text-ui-xs">
            <input type="checkbox" checked={onGoalVerifiedComplete} onChange={(event) => setOnGoalVerifiedComplete(event.target.checked)} data-testid="ai-director-trigger-goal" />
            <span>{intl.formatMessage({ id: "zaicode.director.page.reviewGoal" })}</span>
          </label>
          <label className="flex min-h-6 items-center gap-2 text-ui-xs">
            <input type="checkbox" checked={onTicketCompleted} onChange={(event) => setOnTicketCompleted(event.target.checked)} data-testid="ai-director-trigger-ticket" />
            <span>{intl.formatMessage({ id: "zaicode.director.page.reviewTicket" })}</span>
          </label>
          <label className="flex min-h-6 items-center gap-2 text-ui-xs">
            <input type="checkbox" checked={onExecutorHandback} onChange={(event) => setOnExecutorHandback(event.target.checked)} data-testid="ai-director-trigger-handback" />
            <span>{intl.formatMessage({ id: "zaicode.director.page.reviewHandback" })}</span>
          </label>
          {fallbackAllowed ? (
            <label className="grid gap-1 text-ui-xs">
              <span>{strings.fallback}</span>
              <select className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1" value={directorModelChoiceId(models, fallbackModelId)} onChange={(event) => void rememberModels({ fallbackModelId: event.target.value })}>
                <option value="">{strings.noModel}</option>
                {directorModelOptions(models, fallbackModelId).filter((model) => model.id !== directorModelChoiceId(models, modelId)).map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
              </select>
            </label>
          ) : null}
        </div>

        <div className="my-2 flex flex-wrap gap-1" role="group" aria-label={strings.mode}>
          <Button className="rounded-none" size="sm" variant={customPolicy ? "secondary" : "default"} aria-pressed={!customPolicy} onClick={() => setCustomPolicy(false)}>{strings.defaultPolicy}</Button>
          {/* Label is localized; the packaged acceptance harness selects by
              test id so a machine locale can never hide the control. */}
          <Button className="rounded-none" size="sm" variant={customPolicy ? "default" : "secondary"} aria-pressed={customPolicy} onClick={() => setCustomPolicy(true)} data-testid="ai-director-custom-policy">{strings.customPolicy}</Button>
        </div>
        {customPolicy ? (
          <label className="grid gap-1 text-ui-xs">
            <span>{strings.prompt}</span>
            <textarea className="min-h-20 w-full resize-y border border-border bg-background p-1 text-foreground focus-visible:outline focus-visible:outline-1" value={customPrompt} onChange={(event) => setCustomPrompt(event.target.value)} data-testid="ai-director-custom-prompt" />
          </label>
        ) : (
          <details className="mt-1 border border-border p-1 text-ui-xs">
            <summary className="cursor-pointer">{strings.policyPreview}</summary>
            <pre className="mt-1 whitespace-pre-wrap">{`${ZAICODE_DIRECTOR_SAFETY_CONTRACT}\n\n${ZAICODE_DIRECTOR_DEFAULT_POLICY_TEXT}`}</pre>
          </details>
        )}
      </section>

      <section className="border border-border bg-surface p-2" data-testid="ai-director-projects">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-ui-sm font-medium">{strings.watchedProjects}</h2>
          <span className="text-ui-xs">{intl.formatMessage({ id: "zaicode.director.page.selectedCount" }, { count: selectedProjects.length })}</span>
        </div>
        {projectChoices.length === 0 ? <p className="text-ui-xs">{strings.noProjects}</p> : (
          <ul className="divide-y divide-border">
            {projectChoices.map((project) => {
              const liveCampaign = liveProjectCampaign(project.workspaceKey);
              const liveMember = liveCampaign?.projects.find((entry) => entry.workspaceKey === project.workspaceKey) ?? null;
              const shownLifecycle = liveMember ? directorShownLifecycle(liveMember) : null;
              const isLiveSupervised = Boolean(liveCampaign);
              const isSelected = isLiveSupervised || Boolean(selected[project.workspaceKey]);
              const isRowBusy = busy === `project:${project.workspaceKey}`;
              return (
                <li
                  key={project.workspaceKey}
                  data-testid={`ai-director-project-row-${project.workspaceKey}`}
                  data-director-live={isLiveSupervised ? "on" : "off"}
                  className="grid gap-2 py-2 md:grid-cols-[minmax(10rem,1fr)_minmax(10rem,1fr)]"
                >
                  <label className="flex items-start gap-2 text-ui-xs">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      disabled={isRowBusy}
                      data-testid={`ai-director-project-checkbox-${project.workspaceKey}`}
                      onChange={(event) => void toggleProjectLiveSupervision(project, event.target.checked)}
                    />
                    <span className="grid min-w-0">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate">{project.projectName}</span>
                        <span
                          data-testid={`ai-director-project-status-${project.workspaceKey}`}
                          className="shrink-0 border border-border px-1 text-[10px] uppercase"
                        >
                          {isLiveSupervised
                            ? shownLifecycle?.stage
                              ? intl.formatMessage({ id: "zaicode.director.page.liveOnStage" }, { stage: shownLifecycle.stage })
                              : intl.formatMessage({ id: "zaicode.director.page.liveOn" })
                            : intl.formatMessage({ id: "zaicode.automationStatus.offWord" })}
                        </span>
                      </span>
                      <span className="truncate text-foreground-subtlest">{project.workspacePath}</span>
                      {isLiveSupervised && shownLifecycle?.detail ? (
                        <span className="truncate text-foreground-subtlest">
                          {shownLifecycle.detail}
                        </span>
                      ) : null}
                    </span>
                  </label>
                  {isSelected ? (
                    <div className="grid gap-1">
                      <label className="grid gap-1 text-ui-xs">
                        <span>{fmt("zaicode.director.page.override", { model: strings.model })}</span>
                        <select className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1" value={directorModelChoiceId(models, projectModels[project.workspaceKey] ?? "")} onChange={(event) => void rememberModels({ projectModels: { ...projectModels, [project.workspaceKey]: event.target.value } })}>
                          <option value="">{intl.formatMessage({ id: "zaicode.director.page.useDirectorModel" })}</option>
                          {directorModelOptions(models, projectModels[project.workspaceKey] ?? "").map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
                        </select>
                      </label>
                      <label className="grid gap-1 text-ui-xs">
                        <span>{strings.acceptanceCriteria}</span>
                        <textarea className="min-h-12 w-full resize-y border border-border bg-background p-1 text-foreground focus-visible:outline focus-visible:outline-1" value={criteria[project.workspaceKey] ?? ""} onChange={(event) => setCriteria((current) => ({ ...current, [project.workspaceKey]: event.target.value }))} />
                      </label>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        <div className="mt-2 flex flex-wrap gap-1">
          <Button className="rounded-none" size="sm" onClick={() => void start()} disabled={!autopilots || busy !== null || !modelId || selectedProjects.length === 0 || conflictingProjects.length > 0 || (customPolicy && !customPrompt.trim())} data-testid="ai-director-start">
            {busy === "start" ? "..." : strings.startCampaign}
          </Button>
          {/* SAIHANDOFF XXVII §3: concurrency is one global policy. The save
              needs no single campaign and no exact project-set match; the
              per-campaign form settings still focus the selected projects. */}
          <Button className="rounded-none" size="sm" variant="secondary" onClick={() => void saveForNextIteration()} disabled={!autopilots || busy !== null} data-testid="ai-director-save-next-iteration">
            {strings.saveNextIteration}
          </Button>
          <Button className="rounded-none" size="sm" variant="secondary" onClick={() => void turnOff()} disabled={!autopilots || busy !== null || stoppableCampaigns.length === 0} data-testid="ai-director-off">
            {strings.stopAll}
          </Button>
        </div>
        {conflictingProjects.length > 0 ? <p className="mt-1 text-ui-xs" role="status">{strings.projectConflict} {conflictingProjects.map((project) => project.projectName).join(", ")}</p> : null}
        {activeCampaigns.length > 0 ? <p className="mt-1 text-ui-xs text-foreground-subtlest">{strings.activeSettingsInfo}</p> : null}
        <p className="mt-1 text-ui-xs text-foreground-subtlest">{strings.quick3Notice} {strings.unknownCost}</p>
      </section>

      <ZaicodeAIDirectorDashboard
        campaigns={directorCampaigns}
        activeCampaigns={activeCampaigns}
        latestCampaign={latestCampaign}
        auditById={auditById}
        busy={busy}
        lastRefreshedAt={lastRefreshedAt}
        strings={strings}
        onControl={(campaign, action) => void control(campaign, action)}
        onArchiveFinished={() => void archiveFinished()}
      />
    </div>
  );
}
