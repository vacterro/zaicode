/**
 * T-617 / T-619: operator-facing Director Live Console.
 *
 * Reads the single Host-backed snapshot, NDJSON durable history, live stream
 * events, and correlated session conversations. Never spawns a Host, never
 * polls the Host on a timer (only a local UI clock re-evaluates heartbeat
 * staleness from already-loaded data), and preserves stale data visibly when
 * disconnected.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  DesktopCommandIds,
  type ZCodeSessionInfo,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorChatResult,
  type ZaicodeDirectorConversationItem,
  type ZaicodeDirectorHandoffArtifact,
  type ZaicodeDirectorHistoryPage,
  type ZaicodeDirectorHostLifecycleState,
  type ZaicodeDirectorHostStatusPayload,
  type ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import { ServiceProvider, useOptionalServices } from "@/hooks/useServices.js";
import { useZaicodeActions } from "@/zaicode/zaicodeActions.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  DirectorAuditsAndEvidencePanels,
  DirectorConversationsPanel,
  DirectorLiveEventFeed,
  DirectorLiveLanesSection,
  DirectorProjectInspector,
  DirectorToolsPanel,
  formatConsoleTime,
} from "./ZaicodeDirectorConsolePanels.js";
import { DirectorHandoffsPanel } from "./ZaicodeDirectorHandoffsPanel.js";
import { DirectorConsoleChrome, DirectorHistoryPanel, historyFilterToCategory } from "./ZaicodeDirectorHistoryPanel.js";
import { DirectorInteractPanel } from "./ZaicodeDirectorInteractPanel.js";
import type { DirectorHistoryFilter } from "./zaicodeDirectorHistory.js";
import {
  answerDirectorStatusQuestion,
  resolveDirectorWorkspaceSessions,
  sendDirectorInstruction,
  sendDirectorModelChat,
  type DirectorInstructionReceipt,
  type DirectorStatusAnswer,
} from "./zaicodeDirectorInstruction.js";
import { projectDirectorLive, type DirectorLiveProjection } from "./zaicodeDirectorLiveProjection.js";

const REFRESH_COALESCE_MS = 120;
const LIVENESS_UI_TICK_MS = 5_000;
const ACTIVE_STREAM_SYNC_MS = 2_500;
const CONSOLE_TABS = [
  "LIVE",
  "PROJECTS",
  "HANDOFFS",
  "AUDITS",
  "TOOLS",
  "CONVERSATIONS",
  "INSTRUCTIONS",
  "EVIDENCE",
  "HISTORY",
  "SETTINGS",
] as const;

type ConsoleTab = (typeof CONSOLE_TABS)[number];

type ConsoleDisplayLifecycle = ZaicodeDirectorHostLifecycleState | "SNAPSHOT_UNAVAILABLE";

interface LiveConsoleProps {
  projection: DirectorLiveProjection;
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
  auditCampaigns: readonly ZaicodeAuditCampaign[];
  streamEvents: readonly ZaicodeDirectorStreamEvent[];
  conversations: readonly ZaicodeDirectorConversationItem[];
  handoffs: readonly ZaicodeDirectorHandoffArtifact[];
  hostStatus: ZaicodeDirectorHostStatusPayload | null;
  effectiveLifecycle: ConsoleDisplayLifecycle;
  disconnected: boolean;
  lastRefreshedAt: string | null;
  error: string | null;
  streamLoading: boolean;
  conversationsLoading: boolean;
  handoffsLoading: boolean;
  onRefreshNow: () => void;
  /** T-620: project the caller asked to see; presentation state only. */
  selection?: { workspaceKey: string | null; workspacePath: string | null; requestId: number } | null;
  /** T-620: the merged Director configuration surface, rendered on SETTINGS. */
  settingsSlot?: ReactNode;
  /**
   * SAIHANDOFF-5 §15: the workspace opens on the control surface when nothing is
   * being watched, and on the live monitor when a campaign already runs.
   */
  initialTab?: "LIVE" | "PROJECTS" | "HANDOFFS" | "AUDITS" | "TOOLS" | "CONVERSATIONS" | "EVIDENCE" | "HISTORY" | "SETTINGS";
  /**
   * T-647 / SAIHANDOFF-33 §15: an EXPLICIT navigation request (a successful
   * Start). Live refreshes never change the selected tab; the operator's own
   * choice wins until the next real event.
   */
  tabRequest?: { tab: ConsoleTab; requestId: number } | null;
}

function isDesktopCommandBridgeConnected(): boolean {
  const bridge = (window as unknown as { zcode?: { executeDesktopCommand?: unknown } }).zcode;
  return typeof bridge?.executeDesktopCommand === "function";
}

function isStandaloneDirectorWindow(): boolean {
  try {
    return new URLSearchParams(window.location.search).get("windowKind") === "director-live-console";
  } catch {
    return false;
  }
}

export function ZaicodeDirectorLiveConsoleBody({
  projection,
  campaigns,
  auditCampaigns,
  streamEvents,
  conversations,
  handoffs,
  hostStatus,
  effectiveLifecycle,
  disconnected,
  lastRefreshedAt,
  error,
  streamLoading,
  conversationsLoading,
  handoffsLoading,
  onRefreshNow,
  selection = null,
  settingsSlot = null,
  initialTab = "LIVE",
  tabRequest = null,
}: LiveConsoleProps) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const services = useOptionalServices();
  const agentService = services?.zcodeAgentService ?? null;
  const autopilots = services?.zaicodeAuditAutopilotService ?? null;

  const [tab, setTab] = useState<ConsoleTab>(initialTab);
  const appliedTabRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!tabRequest || appliedTabRequest.current === tabRequest.requestId) return;
    appliedTabRequest.current = tabRequest.requestId;
    setTab(tabRequest.tab);
  }, [tabRequest]);
  const [selectedLaneKey, setSelectedLaneKey] = useState<string | null>(null);
  const [convWorkspaceFilter, setConvWorkspaceFilter] = useState("");
  const [handoffsWorkspaceFilter, setHandoffsWorkspaceFilter] = useState("");
  const [statusQuestion, setStatusQuestion] = useState("");
  const [statusAnswer, setStatusAnswer] = useState<DirectorStatusAnswer | null>(null);
  const [chatCampaignId, setChatCampaignId] = useState("");
  const [chatQuestion, setChatQuestion] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatAllowActions, setChatAllowActions] = useState(true);
  const [stepBusy, setStepBusy] = useState(false);
  const [chatResult, setChatResult] = useState<ZaicodeDirectorChatResult | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [instructionWorkspace, setInstructionWorkspace] = useState("");
  const [instructionSessionId, setInstructionSessionId] = useState("");
  const [instructionText, setInstructionText] = useState("");
  const [instructionReceipt, setInstructionReceipt] = useState<DirectorInstructionReceipt | null>(null);
  const [instructionError, setInstructionError] = useState<string | null>(null);
  const [sessionChoices, setSessionChoices] = useState<readonly ZCodeSessionInfo[]>([]);
  const [historyFilter, setHistoryFilter] = useState<DirectorHistoryFilter>("ALL");
  const [historyWorkspaceKey, setHistoryWorkspaceKey] = useState("");
  const [historyOrder, setHistoryOrder] = useState<"newest" | "oldest">("newest");
  const [historyPageNum, setHistoryPageNum] = useState(1);
  const [historyPageSize, setHistoryPageSize] = useState(20);
  const [hostHistoryPage, setHostHistoryPage] = useState<ZaicodeDirectorHistoryPage | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // T-620 (§7): one bounded scroll owner with a per-tab memory, so switching
  // tabs keeps the pinned band still and returns the operator to where they
  // were reading.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollMemory = useRef<Record<string, number>>({});
  const rememberScroll = () => {
    const el = scrollRef.current;
    if (el) scrollMemory.current[tab] = el.scrollTop;
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = scrollMemory.current[tab] ?? 0;
  }, [tab]);

  // T-620: apply the caller's canonical workspace selection once per request id.
  const appliedSelectionRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!selection || appliedSelectionRequest.current === selection.requestId) return;
    const lane = projection.lanes.find(
      (item) =>
        (selection.workspaceKey && item.workspaceKey === selection.workspaceKey) ||
        (selection.workspacePath && item.workspacePath === selection.workspacePath),
    );
    if (!lane) return;
    appliedSelectionRequest.current = selection.requestId;
    setSelectedLaneKey(`${lane.autopilotId}:${lane.workspaceKey}`);
  }, [projection.lanes, selection]);

  useEffect(() => {
    if (!chatCampaignId) {
      const latest = campaigns.find((c) => c.directorConfig);
      if (latest) setChatCampaignId(latest.autopilotId);
    }
  }, [campaigns, chatCampaignId]);

  useEffect(() => {
    setSessionChoices([]);
    setInstructionError(null);
    if (!agentService || !instructionWorkspace) {
      setInstructionSessionId("");
      return;
    }
    let active = true;
    const lane = projection.lanes.find((item) => item.workspacePath === instructionWorkspace);
    const knownSessionIds = [
      ...(lane?.sessionId ? [lane.sessionId] : []),
      ...conversations
        .filter((c) => c.workspaceKey === lane?.workspaceKey && c.targetSessionId)
        .map((c) => c.targetSessionId!),
    ];
    void resolveDirectorWorkspaceSessions(
      { listSessions: (params) => agentService.listSessions(params as never) as never },
      { workspacePath: instructionWorkspace, workspaceIdentity: lane?.workspaceKey, knownSessionIds },
    )
      .then((choices) => {
        if (!active) return;
        setSessionChoices(choices);
        setInstructionSessionId((cur) => (choices.some((c) => c.sessionId === cur) ? cur : ""));
      })
      .catch((caught: unknown) => {
        if (active) setInstructionError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => { active = false; };
  }, [agentService, conversations, instructionWorkspace, projection.lanes]);

  useEffect(() => {
    if (tab !== "HISTORY" || !autopilots?.listDirectorHistory) return;
    let active = true;
    setHistoryLoading(true);
    setHistoryError(null);
    void autopilots
      .listDirectorHistory({
        limit: historyPageSize,
        page: historyPageNum,
        order: historyOrder,
        filters: { category: historyFilterToCategory(historyFilter), workspaceKey: historyWorkspaceKey || undefined },
      })
      .then((result) => { if (active) setHostHistoryPage(result); })
      .catch((caught: unknown) => { if (active) setHistoryError(caught instanceof Error ? caught.message : String(caught)); })
      .finally(() => { if (active) setHistoryLoading(false); });
    return () => { active = false; };
  }, [autopilots, historyFilter, historyOrder, historyPageNum, historyPageSize, historyWorkspaceKey, lastRefreshedAt, tab]);

  const askStatus = () => {
    setStatusAnswer(answerDirectorStatusQuestion(statusQuestion, { projection, campaigns, auditCampaigns, streamEvents, conversations }));
  };

  const sendChat = async (overridePrompt?: string) => {
    const askFn = autopilots?.askDirectorModel;
    const text = (overridePrompt ?? chatQuestion).trim();
    if (!askFn || !chatCampaignId || !text) return;
    setChatBusy(true);
    setChatError(null);
    try {
      const result = await sendDirectorModelChat((req) => askFn(req), {
        autopilotId: chatCampaignId,
        prompt: text,
        allowActions: chatAllowActions,
      });
      setChatResult(result);
      if (result.ok) {
        if (!overridePrompt) setChatQuestion("");
        onRefreshNow();
      } else {
        setChatError(result.error ?? fmt("zaicode.director.consoleModelRequestFailed"));
      }
    } catch (caught) {
      setChatError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setChatBusy(false);
    }
  };

  const runSupervisoryStep = async () => {
    if (!autopilots?.step || !chatCampaignId) return;
    setStepBusy(true);
    setChatError(null);
    try {
      await autopilots.step(chatCampaignId);
      onRefreshNow();
    } catch (caught) {
      setChatError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setStepBusy(false);
    }
  };

  const canPopOutWindow = isDesktopCommandBridgeConnected() && !isStandaloneDirectorWindow();
  const handleOpenWindow = canPopOutWindow
    ? () => {
        const bridge = (window as unknown as {
          zcode?: { executeDesktopCommand?: (id: string) => void };
        }).zcode;
        bridge?.executeDesktopCommand?.(DesktopCommandIds.OpenDirectorLiveConsole);
      }
    : null;

  const submitInstruction = async () => {
    if (!agentService || !instructionWorkspace || !instructionSessionId) {
      setInstructionError(fmt("zaicode.director.selectSessionFirst"));
      return;
    }
    setInstructionError(null);
    const lane = projection.lanes.find((item) => item.workspacePath === instructionWorkspace);
    try {
      const receipt = await sendDirectorInstruction(
        {
          listSessions: (params) => agentService.listSessions(params as never) as never,
          sendCommand: (params) => agentService.sendConversationCommandV4(params as never),
        },
        { workspacePath: instructionWorkspace, workspaceIdentity: lane?.workspaceKey, sessionId: instructionSessionId },
        instructionText,
      );
      setInstructionReceipt(receipt);
      if (!receipt.accepted) setInstructionError(fmt("zaicode.director.hostRejected", { reason: receipt.reasonCode ?? receipt.status }));
      else setInstructionText("");
    } catch (caught) {
      setInstructionError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const selectedLane = projection.lanes.find((l) => `${l.autopilotId}:${l.workspaceKey}` === selectedLaneKey) ?? null;
  const selectedCampaign = selectedLane ? campaigns.find((c) => c.autopilotId === selectedLane.autopilotId) ?? null : null;
  const totalDurableEvents = campaigns.reduce((sum, c) => sum + (c.directorEventsTotal ?? c.directorEvents?.length ?? 0), 0);
  const hostIdentityText = hostStatus?.hostId
    ? `${hostStatus.hostId}${hostStatus.hostPid ? ` (PID ${hostStatus.hostPid})` : ""}${hostStatus.windowId ? ` · win #${hostStatus.windowId}` : ""}${hostStatus.workspaceLabel ? ` · ${hostStatus.workspaceLabel}` : ""}`
    : services ? fmt("zaicode.director.attachedLocalHost") : fmt("zaicode.director.noneHost");

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col gap-2 overflow-hidden bg-background p-3 text-foreground"
      data-testid="director-live-console"
    >
      {/* T-620 (§7): header, tabs and counters are one fixed band. Only the tab
          viewport below scrolls, so a long handoff or a history page can neither
          resize the pinned regions nor clip their content. */}
      <div className="flex shrink-0 flex-col gap-2" data-testid="director-live-fixed">
      <DirectorConsoleChrome
        tabs={CONSOLE_TABS}
        activeTab={tab}
        onSelectTab={(name) => setTab(name as (typeof CONSOLE_TABS)[number])}
        projection={projection}
        hostIdentityText={hostIdentityText}
        effectiveLifecycle={effectiveLifecycle}
        disconnected={disconnected}
        lastRefreshedText={formatConsoleTime(lastRefreshedAt)}
        lastProgressText={formatConsoleTime(projection.lastVerifiedProgressAt)}
        error={error}
        onRefreshNow={onRefreshNow}
        onOpenWindow={handleOpenWindow}
      />
      </div>

      <div
        ref={scrollRef}
        onScroll={rememberScroll}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain pr-1"
        data-testid="director-live-scroll"
      >
      {tab === "LIVE" || tab === "PROJECTS" ? (
        <>
          <DirectorLiveLanesSection
            projection={projection}
            selectedLaneKey={selectedLaneKey}
            onSelectLane={(key) => setSelectedLaneKey((cur) => (cur === key ? null : key))}
            disconnected={disconnected}
          />
          {selectedLane ? (
            <DirectorProjectInspector
              lane={selectedLane}
              campaign={selectedCampaign}
              onJumpHandoffs={(wk) => { setHandoffsWorkspaceFilter(wk); setTab("HANDOFFS"); }}
              onJumpHistory={(wk) => { setHistoryWorkspaceKey(wk); setHistoryPageNum(1); setTab("HISTORY"); }}
              onJumpConversations={(wk) => { setConvWorkspaceFilter(wk); setTab("CONVERSATIONS"); }}
              onTargetInstruction={(wsPath) => { setInstructionWorkspace(wsPath); setTab("INSTRUCTIONS"); }}
            />
          ) : null}
        </>
      ) : null}

      {tab === "HANDOFFS" ? (
        <DirectorHandoffsPanel
          handoffs={handoffs}
          loading={handoffsLoading}
          workspaceFilter={handoffsWorkspaceFilter}
          onWorkspaceFilterChange={setHandoffsWorkspaceFilter}
          projectChoices={[...new Map(projection.lanes.map((lane) => [lane.workspaceKey, lane.projectName])).entries()]}
          onOpenExecutorSession={(wsPath, sid) => { setInstructionWorkspace(wsPath); setInstructionSessionId(sid); setTab("INSTRUCTIONS"); }}
          onLoadA3Reports={(auditCampaignId) =>
            autopilots?.readDirectorAuditReport
              ? autopilots.readDirectorAuditReport(auditCampaignId)
              : Promise.resolve(null)
          }
          onJumpReaudit={(wk) => { setConvWorkspaceFilter(wk); setTab("CONVERSATIONS"); }}
        />
      ) : null}

      {tab === "SETTINGS" && settingsSlot ? settingsSlot : null}

      {tab === "AUDITS" || tab === "EVIDENCE" || (tab === "SETTINGS" && !settingsSlot) ? (
        <DirectorAuditsAndEvidencePanels
          tab={tab}
          campaigns={campaigns}
          auditCampaigns={auditCampaigns}
          projection={projection}
          hostIdentityText={hostIdentityText}
          effectiveLifecycle={effectiveLifecycle}
          hostStatus={hostStatus}
          desktopBridgeConnected={isDesktopCommandBridgeConnected()}
        />
      ) : null}

      {tab === "TOOLS" ? <DirectorToolsPanel events={streamEvents} loading={streamLoading} /> : null}
      {tab === "CONVERSATIONS" ? (
        <DirectorConversationsPanel
          items={conversations}
          campaigns={campaigns}
          workspaceFilter={convWorkspaceFilter}
          onWorkspaceFilterChange={setConvWorkspaceFilter}
          lanes={projection.lanes}
          loading={conversationsLoading}
          onTargetSession={(wsPath, sid) => { setInstructionWorkspace(wsPath); setInstructionSessionId(sid); setTab("INSTRUCTIONS"); }}
        />
      ) : null}
      {tab === "HISTORY" ? (
        <DirectorHistoryPanel
          hostPage={hostHistoryPage} campaigns={campaigns} lanes={projection.lanes}
          filter={historyFilter} workspaceKey={historyWorkspaceKey} order={historyOrder}
          page={historyPageNum} pageSize={historyPageSize} loading={historyLoading} error={historyError}
          onFilterChange={(next) => { setHistoryFilter(next); setHistoryPageNum(1); }}
          onWorkspaceKeyChange={(next) => { setHistoryWorkspaceKey(next); setHistoryPageNum(1); }}
          onOrderChange={(next) => { setHistoryOrder(next); setHistoryPageNum(1); }}
          onPageChange={setHistoryPageNum}
          onPageSizeChange={(next) => { setHistoryPageSize(next); setHistoryPageNum(1); }}
        />
      ) : null}
      {tab === "INSTRUCTIONS" ? (
        <DirectorInteractPanel
          lanes={projection.lanes} campaigns={campaigns}
          hasAgentService={Boolean(agentService)} hasDirectorChat={Boolean(autopilots?.askDirectorModel)}
          statusQuestion={statusQuestion} statusAnswer={statusAnswer}
          onStatusQuestionChange={setStatusQuestion} onAskStatus={askStatus}
          chatCampaignId={chatCampaignId} chatQuestion={chatQuestion} chatBusy={chatBusy}
          chatResult={chatResult} chatError={chatError}
          chatAllowActions={chatAllowActions} onChatAllowActionsChange={setChatAllowActions}
          onChatCampaignChange={setChatCampaignId} onChatQuestionChange={setChatQuestion}
          onSendChat={() => void sendChat()}
          onQuickPrompt={(text) => void sendChat(text)}
          onRunSupervisoryStep={() => void runSupervisoryStep()}
          stepBusy={stepBusy}
          instructionWorkspace={instructionWorkspace} instructionSessionId={instructionSessionId}
          instructionText={instructionText} sessionChoices={sessionChoices}
          instructionReceipt={instructionReceipt} instructionError={instructionError}
          onInstructionWorkspaceChange={setInstructionWorkspace}
          onInstructionSessionChange={setInstructionSessionId}
          onInstructionTextChange={setInstructionText}
          onSubmitInstruction={() => void submitInstruction()}
        />
      ) : null}

      {/* T-620 (§6): one execution stream, in ONE place, collapsed by default.
          It is no longer appended under every tab. */}
      {tab === "LIVE" ? (
        <details className="mt-2 border border-border bg-surface p-2" data-testid="director-live-stream-panel">
          <summary className="cursor-pointer text-ui-sm font-medium">{fmt("zaicode.director.liveStreamTitle")}</summary>
          <DirectorLiveEventFeed streamEvents={streamEvents} campaigns={campaigns} />
          <p className="mt-2 text-ui-xs text-foreground-subtlest">
            {fmt("zaicode.director.liveStreamSummary", { events: totalDurableEvents, audits: auditCampaigns.length, stream: streamEvents.length })}
          </p>
        </details>
      ) : null}
      </div>
    </div>
  );
}

/** Connected shell: one subscription per monitor, stale-preserving, UI-only liveness clock. */
export function ZaicodeDirectorLiveConsole({
  hostStatus = null,
  connectionGeneration = 0,
  selection = null,
  settingsSlot = null,
  initialTab = "LIVE",
  tabRequest = null,
}: {
  hostStatus?: ZaicodeDirectorHostStatusPayload | null;
  connectionGeneration?: number;
  selection?: { workspaceKey: string | null; workspacePath: string | null; requestId: number } | null;
  settingsSlot?: ReactNode;
  initialTab?: "LIVE" | "PROJECTS" | "HANDOFFS" | "AUDITS" | "TOOLS" | "CONVERSATIONS" | "EVIDENCE" | "HISTORY" | "SETTINGS";
  tabRequest?: { tab: ConsoleTab; requestId: number } | null;
} = {}) {
  const { intl } = useZCodeIntl();
  // One identity per language: `refresh` depends on it and an effect runs `refresh`. Made anew on every
  // render it reloaded the console without end and the window hung.
  const fmt = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const services = useOptionalServices();
  // T-620: the embedded workspace is reached by in-app navigation, which records
  // its target in the shared action store instead of opening a window.
  const requestedSelection = useZaicodeActions((state) => state.directorSelection);
  const effectiveSelection = selection ?? requestedSelection;
  const autopilots = services?.zaicodeAuditAutopilotService ?? null;
  const audits = services?.zaicodeAuditService ?? null;
  const [campaigns, setCampaigns] = useState<readonly ZaicodeAuditAutopilotCampaign[]>([]);
  const [auditCampaigns, setAuditCampaigns] = useState<readonly ZaicodeAuditCampaign[]>([]);
  const [streamEvents, setStreamEvents] = useState<readonly ZaicodeDirectorStreamEvent[]>([]);
  const [conversations, setConversations] = useState<readonly ZaicodeDirectorConversationItem[]>([]);
  const [handoffs, setHandoffs] = useState<readonly ZaicodeDirectorHandoffArtifact[]>([]);
  const [streamLoading, setStreamLoading] = useState(false);
  const [conversationsLoading, setConversationsLoading] = useState(false);
  const [handoffsLoading, setHandoffsLoading] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);
  const [snapshotUnavailable, setSnapshotUnavailable] = useState(false);
  const [replayState, setReplayState] = useState<ZaicodeDirectorHostLifecycleState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const refreshSeq = useRef(0);
  const lastStreamSeq = useRef(0);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), LIVENESS_UI_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    if (!autopilots && !audits) {
      setSnapshotUnavailable(true);
      setError(fmt("zaicode.director.hostNotAttached"));
      return;
    }
    setStreamLoading(true);
    setConversationsLoading(true);
    setHandoffsLoading(true);
    const [campaignResult, auditResult, streamResult, convResult, handoffResult] = await Promise.allSettled([
      autopilots ? autopilots.list({ includeArchived: true }) : Promise.resolve([]),
      audits ? audits.getState() : Promise.resolve(null),
      autopilots?.listDirectorLiveEvents ? autopilots.listDirectorLiveEvents({ limit: 100 }) : Promise.resolve([]),
      autopilots?.listDirectorConversations ? autopilots.listDirectorConversations({ limit: 100 }) : Promise.resolve([]),
      autopilots?.listDirectorHandoffs ? autopilots.listDirectorHandoffs({ limit: 50 }) : Promise.resolve([]),
    ]);
    if (seq !== refreshSeq.current) return;
    setStreamLoading(false);
    setConversationsLoading(false);
    setHandoffsLoading(false);

    const failures: string[] = [];
    if (campaignResult.status === "fulfilled") setCampaigns(campaignResult.value);
    else failures.push(fmt("zaicode.director.campaignSnapshotUnavailable"));
    if (auditResult.status === "fulfilled") setAuditCampaigns(auditResult.value?.campaigns ?? []);
    else failures.push(fmt("zaicode.director.auditSnapshotUnavailable"));
    if (streamResult.status === "fulfilled") {
      setStreamEvents(streamResult.value);
      const maxSeq = streamResult.value.reduce((acc, ev) => Math.max(acc, ev.eventSequence), 0);
      if (maxSeq > lastStreamSeq.current) lastStreamSeq.current = maxSeq;
    }
    if (convResult.status === "fulfilled") setConversations(convResult.value);
    if (handoffResult.status === "fulfilled") setHandoffs(handoffResult.value);

    const failed = failures.length > 0;
    setSnapshotUnavailable(failed);
    setError(failed ? failures.join("; ") : null);
    if (!failed) {
      setLastRefreshedAt(new Date().toISOString());
      setNowMs(Date.now());
      setReplayState(hostStatus?.state === "HOST_REATTACHED" ? "EVENT_REPLAY_COMPLETE" : "SNAPSHOT_RESTORED");
    }
  }, [audits, autopilots, hostStatus?.state, fmt]);

  useEffect(() => {
    if (hostStatus?.state === "HOST_DISCONNECTED" || hostStatus?.state === "RECONNECTING") {
      setReplayState(null);
      return;
    }
    void refresh();
  }, [connectionGeneration, hostStatus?.state, refresh]);

  useEffect(() => {
    if (!autopilots?.onDidChange) return;
    let scheduled: ReturnType<typeof setTimeout> | null = null;
    const disposable = autopilots.onDidChange(() => {
      if (scheduled !== null) return;
      scheduled = setTimeout(() => { scheduled = null; void refresh(); }, REFRESH_COALESCE_MS);
    });
    return () => { if (scheduled !== null) clearTimeout(scheduled); disposable.dispose(); };
  }, [autopilots, refresh]);

  const disconnected =
    snapshotUnavailable || !services || hostStatus?.state === "HOST_DISCONNECTED" || hostStatus?.state === "RECONNECTING";
  const effectiveLifecycle: ConsoleDisplayLifecycle =
    hostStatus?.state === "HOST_DISCONNECTED" || hostStatus?.state === "RECONNECTING"
      ? hostStatus.state
      : snapshotUnavailable
        ? "SNAPSHOT_UNAVAILABLE"
        : replayState ?? hostStatus?.state ?? (services ? "HOST_ATTACHED" : "HOST_DISCONNECTED");

  // T-620 (§10): LIVE is a view of CURRENT work. Archived and operator-stopped
  // campaigns stay in HISTORY -- they are never deleted and never hidden there,
  // but they must not fill the live lanes or the live counters.
  const liveCampaigns = useMemo(
    () => campaigns.filter((campaign) => !campaign.archivedAt && campaign.state !== "STOPPED"),
    [campaigns],
  );
  const projection = useMemo(
    () => projectDirectorLive(liveCampaigns, auditCampaigns, nowMs, { streamEvents, hostConnectionState: effectiveLifecycle }),
    [auditCampaigns, effectiveLifecycle, liveCampaigns, nowMs, streamEvents],
  );

  // SAIHANDOFF-25 §11D: during long-running active waves, pull incremental
  // read-only live stream deltas after the durable monotonic cursor so tool and
  // model events appear immediately without waiting for the next campaign save
  // and without creating any extra model calls.
  useEffect(() => {
    // T-620 (§8): a QUEUED campaign has zero active workers, so gating the delta
    // read on `activeWorkerJobs` froze the console exactly when the operator
    // needed to see queued -> claimed -> running. Gate on "is anything being
    // watched" instead; this is a read-only reconciliation, never a model call.
    if (disconnected || !autopilots?.listDirectorLiveEvents || projection.lanes.length === 0) {
      return;
    }
    let active = true;
    const timer = setInterval(() => {
      void autopilots
        .listDirectorLiveEvents!({ afterSequence: lastStreamSeq.current, limit: 80 })
        .then((delta) => {
          if (!active || delta.length === 0) return;
          const nextMax = delta.reduce((acc, ev) => Math.max(acc, ev.eventSequence), lastStreamSeq.current);
          lastStreamSeq.current = nextMax;
          setStreamEvents((prev) => {
            const byId = new Map(prev.map((ev) => [ev.eventId, ev]));
            for (const ev of delta) byId.set(ev.eventId, ev);
            return [...byId.values()].sort((a, b) => a.eventSequence - b.eventSequence).slice(-120);
          });
          setNowMs(Date.now());
        })
        .catch((caught: unknown) => {
          // Never swallow a read failure: say the live feed is unavailable
          // instead of letting a frozen list look like quiet progress.
          if (!active) return;
          setError(
            fmt("zaicode.director.liveStreamReadFailed", { error: caught instanceof Error ? caught.message : String(caught) }),
          );
        });
    }, ACTIVE_STREAM_SYNC_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [autopilots, disconnected, projection.lanes.length]);

  return (
    <ZaicodeDirectorLiveConsoleBody
      projection={projection}
      campaigns={campaigns}
      auditCampaigns={auditCampaigns}
      streamEvents={streamEvents}
      conversations={conversations}
      handoffs={handoffs}
      hostStatus={hostStatus}
      effectiveLifecycle={effectiveLifecycle}
      disconnected={disconnected}
      lastRefreshedAt={lastRefreshedAt}
      error={error}
      streamLoading={streamLoading}
      conversationsLoading={conversationsLoading}
      handoffsLoading={handoffsLoading}
      onRefreshNow={() => void refresh()}
      selection={effectiveSelection}
      settingsSlot={settingsSlot}
      initialTab={initialTab}
      tabRequest={tabRequest}
    />
  );
}

export function ZaicodeDirectorLiveConsoleRoot({
  services,
  hostStatus = null,
  connectionGeneration = 0,
  selection = null,
  settingsSlot = null,
  initialTab = "LIVE",
}: {
  services: Parameters<typeof ServiceProvider>[0]["services"] | null;
  hostStatus?: ZaicodeDirectorHostStatusPayload | null;
  connectionGeneration?: number;
  selection?: { workspaceKey: string | null; workspacePath: string | null; requestId: number } | null;
  settingsSlot?: ReactNode;
  initialTab?: "LIVE" | "PROJECTS" | "HANDOFFS" | "AUDITS" | "TOOLS" | "CONVERSATIONS" | "EVIDENCE" | "HISTORY" | "SETTINGS";
}) {
  if (!services) {
    return (
      <ZaicodeDirectorLiveConsole
        hostStatus={hostStatus}
        connectionGeneration={connectionGeneration}
        selection={selection}
        settingsSlot={settingsSlot}
        initialTab={initialTab}
      />
    );
  }
  return (
    <ServiceProvider services={services}>
      <ZaicodeDirectorLiveConsole
        hostStatus={hostStatus}
        connectionGeneration={connectionGeneration}
        selection={selection}
        settingsSlot={settingsSlot}
      />
    </ServiceProvider>
  );
}

export const directorLiveRefreshDelay = REFRESH_COALESCE_MS;
