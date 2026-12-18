import { zaicodeActiveText } from "@/i18n/activeText.js";
import { resolveSelectionSideInheritedModel } from "@/lib/selectionSideInheritedModel.js";
import { useZaicodeActionCues } from "@/zaicode/zaicodeActionCueRuntime.js";
import { useStartPlanRecommendation } from "@/hooks/useStartPlanRecommendation.js";
import type { SessionCreateSource } from "@zcode/shared";
import { reportSessionCreate } from "@/lib/sessionCreateTelemetry.js";
import { stopZaicodeAutoRetryForError } from "@/zaicode/zaicodeAutoRetry.js";
import { getLocalTtftObserver } from "@/v4/telemetry/localTtftObserver.js";
import { conversationUserTurnKey, sendUserTurnOnce } from "@/v4/conversationUserTurnIdempotency.js";
import { selectNewestEditableQueuedItem, type EditableQueueItem } from "@/v4/queuedComposerEdit.js";
import {
  lastSentUserInputComposerContent,
  queuedItemComposerContent,
  type ComposerRestoreRequest,
} from "@/v4/queueComposerRecall.js";
import {
  queueEditAppliedInProjection,
  queueEditOutcome,
  resolveEditableQueueItem,
} from "@/v4/queueInlineEdit.js";
import {
  classifyQueueCancelAck,
  classifyQueueLifecycleRaceAck,
  isQueueItemGoneAck,
  queueCancelInlineNotice,
  queueCancelNeedsReconcile,
  queueCancelNeedsReport,
} from "@/v4/queueCancelDisposition.js";
/* oxlint-disable eslint(max-lines) -- SessionPane 是单 pane 竖切的命令编排收口（订阅/发送/停止/fork/edit/retry/queue/slash 全集），与旧 ChatView 同粒度；HEAD 已超限（693 行计数），拆散命令组会打散 dispatchCommand/snapshotRef 的闭包纪律。 */
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Hand } from "lucide-react";
import {
  BUILTIN_MODEL_PROVIDER_IDS,
  buildCustomSupplierKey,
  TID_CHAT_EMPTY,
  TID_V4_SESSION_PANE,
  testId,
  ZCODE_AGENT_PROVIDER,
  providerQuotaCircuit,
} from "@zcode/shared";
import type {
  ConversationShareAccessMode,
  GitChangeSourceId,
  GitRepositorySummary,
  ZCodeProvider,
  ZCodeTaskChangeSummary,
} from "@zcode/shared";
import type {
  AttachmentRef,
  CommandAck,
  CommandEnvelope,
  CommandType,
  ConversationSnapshot,
  ConversationRowTarget,
  SessionErrorInfo,
  SessionModelTransition,
  V4ConversationFileChangesResult,
} from "@zcode/shared/zcode-protocol-v4";
import { isRecognizedContinueCommand } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import {
  getConversationShareErrorDetails,
  resolveConversationShareFallbackIssueCode,
  resolveConversationSharePublishErrorMessageId,
  sanitizeConversationShareWarnings,
} from "@/lib/conversationShareError.js";
import { isThoughtLevelOff, isZaicodeProductMode, localizeConversationShareUrl } from "@zcode/shared";
import { ZaicodeTodoGauge } from "@/v4/ZaicodeTodoGauge.js";
import { pickZaicodeFallbackModel } from "@/zaicode/zaicodeModelFallback.js";
import {
  composerQuotaFailureKind,
  noteComposerQuotaExhaustion,
  routeComposerSelection,
  vendorResetAtForProvider,
} from "@/zaicode/zaicodeQuotaRoute.js";
import { readZaicodeEnginesState } from "@/zaicode/zaicodeEngines.js";
import type {
  ConversationShareAllowedArtifact,
  ConversationShareTurnPreflightResult,
  ImportedConversationShare,
} from "@zcode/services";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import { WORKSPACE_FILE_DRAG_MIME } from "@/lib/workspaceFileDrag.js";
import { buildChatSessionScrollMemoryKey } from "@/lib/chatSessionScrollMemory.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { SessionOpenTrigger } from "@/lib/sessionOpenArmsTelemetry.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import { resolveWorkflowResumeHandler } from "@/v4/workflowResumeGate.js";
import {
  workflowSessionModelOf,
  type WorkflowRunSettingsChange,
} from "@/components/workflow-timeline/workflowRunSettings.js";
import { useWorkflowRunJournalSummaries } from "@/hooks/useWorkflowRunJournalSummaries.js";
import { usePlanIdentitySnapshot } from "@/hooks/usePlanIdentitySnapshot.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZaicodeSessionDriftCopy } from "@/zaicode/useZaicodeSessionDriftCopy.js";
import { useWorkspaceHomePath } from "@/hooks/useWorkspaceHomePath.js";
import { prepareWorkspaceWithZCodeSessionService } from "@/hooks/useWorkspacePrepare.js";
import {
  createCodingPlanFunnelContext,
  resolveCodingPlanEntryPlanState,
} from "@/lib/codingPlanFunnelTelemetry.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { parseModelPickerValue } from "@/lib/zcodeSessionProjection.js";
import { captureComposerRecentSubmission } from "@/lib/composerRecent.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import {
  buildDraftCreateConfigPayload,
  useDraftConfigControl,
} from "@/v4/composer/useDraftConfigControl.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";
import { formatModelChangeLabel } from "@/v4/composer/modelTriggerDisplay.js";
import { resolveAppFollowupMode } from "@/v4/composer/followupModeSettings.js";
import {
  createComposerSubmissionConfig,
  resolveComposerSubmissionBlock,
  type ComposerSubmissionBlock,
  type ComposerSubmissionConfig,
} from "@/v4/composer/composerSubmissionConfig.js";
import { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import { projectSessionConfigToTaskConfigOptions } from "@/v4/composer/sessionConfigTaskCache.js";
import { useDraftRuntimeRebuildGate } from "@/v4/composer/useDraftRuntimeRebuildGate.js";
import { useDraftModelReadinessGate } from "@/v4/composer/useDraftModelReadinessGate.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import {
  DEFAULT_CONVERSATION_SHARE_ACCESS_MODE,
  DEFAULT_CONVERSATION_SHARE_DOCK_STATE,
  getConversationShareDockState,
  getConversationShareSelectedProductTurnIds,
  getConversationShareSelectedRowIds,
  useConversationShareSelectionStore,
  type ConversationShareDisplayWarnings,
} from "@/store/conversationShareSelectionStore.js";
import type { GroupedDraftTaskState } from "@/store/zcodeSessionStoreTypes.js";
import {
  ConversationComposer,
  type ConversationComposerSendOptions,
  type ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { shouldIgnoreEscapeForStopGeneration } from "@/v4/composer/escapeStop.js";
import { ConversationDraftEmptyState } from "@/v4/ConversationDraftEmptyState.js";
import { SaiasuiHost } from "@/zaicode/saiasui/SaiasuiHost.js";
import { ConversationDraftSuggestedPromptsContainer } from "@/v4/ConversationDraftSuggestedPromptsContainer.js";
import { ConversationHeader, type PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import { ConversationQueuePanel, isQueueItemGuideable } from "@/v4/ConversationQueuePanel.js";
import { useZaicodeClearQueue, type ZaicodeQueueCancelResult } from "@/v4/useZaicodeClearQueue.js";
import {
  hasZaicodeNightHunt,
  ZAICODE_NIGHT_HUNT_COMMAND,
  zaicodeNightHuntTexts,
} from "@/zaicode/zaicodeNightHunt.js";
import {
  classifyQueueActionAck,
  describeQueueRefusal,
  queueActionNeedsReport,
  queuePauseKinds,
  staleAckIsAuthorityBlocked,
} from "@/v4/queueActionOutcome.js";
import {
  isZaicodeClearProjectionVerified,
  useZaicodeAfterClear,
  useZaicodeClearSession,
  useZaicodeSaipen,
} from "@/zaicode/zaicodeSaipen.js";
import {
  isSessionRetired,
  useIsSessionRetired,
  isRetiredSessionError,
} from "@/zaicode/zaicodeCleanupFence.js";
import { ZaicodeWhereAmI } from "@/zaicode/ZaicodeWhereAmI.js";
import {
  adoptZaicodeComposerModel,
  subscribeZaicodeComposerModel,
} from "@/zaicode/zaicodeDefaultModel.js";
import {
  describeZaicodeEffortSwitchPhase,
  zaicodeEffortSwitchPhase,
  zaicodeEffortSwitchPlan,
  zaicodeLiveSwitchAckIsCurrent,
} from "@/zaicode/zaicodeLiveConfigSwitch.js";
import { useZaicodeAutoSessionTitle } from "@/zaicode/zaicodeAutoTitle.js";
import { useZaicodeAutoRetry } from "@/zaicode/zaicodeAutoRetry.js";
import {
  useZaicodeQueueAutoResume,
  executeZaicodeQueueAutoResume,
  executeZaicodeQueueManualResume,
} from "@/zaicode/zaicodeQueueAutoResume.js";
import { zaicodeRunClock } from "@/zaicode/zaicodeRunClock.js";
import { zaicodeRetryClassOf } from "@/zaicode/zaicodeRetryPolicy.js";
import { buildZaicodeA3Command } from "@/zaicode/zaicodeA3.js";
import { projectPendingGuideQueue } from "@/v4/pendingGuideProjection.js";
import { ConversationQuotaBanner } from "@/v4/ConversationQuotaBanner.js";
import { PendingCommandRecoveryBanner } from "@/v4/PendingCommandRecoveryBanner.js";
import { WorkspaceHookPendingBanner } from "@/v4/WorkspaceHookPendingBanner.js";
import { ConversationStatusPanel } from "@/v4/ConversationStatusPanel.js";
import {
  resolveConversationSubscriptionSurface,
  SessionSubscriptionErrorPanel,
} from "@/v4/SessionSubscriptionErrorPanel.js";
import {
  isSessionNotFoundSubscriptionFault,
  isSessionStorageUnavailableSubscriptionFault,
} from "@/v4/subscriptionDiagnostics.js";
import { resolveZaicodeSessionFallbackNavigation } from "@/zaicode/zaicodeSessionFreshChatFallback.js";
import { Spinner } from "@/components/ui/spinner.js";
import { clearZaicodeContinueIncidentForSession } from "@/zaicode/zaicodeContinueIncidents.js";
import { useZaicodeSessionBriefs } from "@/zaicode/zaicodeContinue.js";
import { useZaicodeHomeProjects } from "@/zaicode/home/ZaicodeHomeFleet.js";
import {
  resolveConversationOpenStage,
  SessionConversationLoadingPanel,
} from "@/v4/SessionConversationLoadingPanel.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import { ConversationTimingBreakdown } from "@/v4/ConversationTimingBreakdown.js";
import { ConversationShareImportNotice } from "@/v4/ConversationShareImportNotice.js";
import { ConversationShareConfirmationDock } from "@/v4/ConversationShareConfirmationDock.js";
import { ConversationShareSuccessDock } from "@/v4/ConversationShareSuccessDock.js";
import {
  ConversationShareSelectionDock,
  type ConversationShareSelectionPreflightState,
} from "@/v4/ConversationShareSelectionDock.js";
import { ConversationShareSelectionPanel } from "@/v4/ConversationShareSelectionPanel.js";
import { ConversationShareSelectionReopenTab } from "@/v4/ConversationShareSelectionReopenTab.js";
import { ConversationShareSelectionScrim } from "@/v4/ConversationShareSelectionScrim.js";
import {
  buildConversationSharePreflightCacheEntries,
  conversationSharePreflightCacheKey,
  conversationShareTurnFingerprint,
  dedupeConversationShareIssues,
  getMissingConversationSharePreflightTurnIds,
} from "@/v4/conversationSharePreflightCache.js";
import { ConversationBottomDockTransition } from "@/v4/ConversationBottomDockTransition.js";
import { ensureConversationShareAttempt } from "@/v4/conversationShareAttempt.js";
import { useConversationShareSelectionOutsideDismiss } from "@/v4/useConversationShareSelectionOutsideDismiss.js";
import {
  resolveConversationSelectionTooltipEnabled,
  resolveConversationShareBackgroundScrollLocked,
  resolveConversationShareSelectionPanelVisible,
} from "@/v4/conversationShareModePolicy.js";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";
import { buildConversationTurnNavigatorItems } from "@/v4/conversationTurnNavigatorHelpers.js";
import { SessionPluginReferenceIconBoundary } from "@/v4/SessionPluginReferenceIconProvider.js";
import {
  resolveConversationStatusPanelVariant,
  shouldUseConversationStatusPanelInlineLayout,
} from "@/v4/conversationLayout.js";
import {
  buildConversationStatusPanelModel,
  resolveSoleRunningWorkflowRunTarget,
} from "@/v4/conversationStatusPanelModel.js";
import type { ConversationStatusPanelWorkflowRunTarget } from "@/v4/conversationStatusPanelModel.js";
import {
  buildWorkflowRunByRunId,
  buildWorkflowRunByToolCallId,
  buildWorkflowRunPendingQuestionsByRunId,
  buildWorkflowGraphByToolCallId,
} from "@/v4/workflowRunCardJoin.js";
import { buildWorkflowDraftByToolCallId } from "@/v4/workflowDraftJoin.js";
import {
  WORKFLOW_RUN_DIRECTORY_LIMIT,
  countEndedWorkflowRuns,
  workflowRunDirectoryRefreshKey,
} from "@/v4/workflowRunDirectoryModel.js";
import {
  hasOlderRows,
  shouldAutoLoadIncompleteLeadingTurn,
} from "@/v4/conversationProjectionStore.js";
import type {
  ConversationFileChangesRequestOptions,
  ConversationRowRenderContext,
} from "@/v4/conversationRowContext.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import {
  advanceAssistantPreviewPptxAutoOpenGate,
  createAssistantPreviewPptxAutoOpenGateState,
  resolveLatestCompletedAssistantPreviewTurn,
  type AssistantPreviewPptxAutoOpenTarget,
} from "@/v4/assistantPreviewPptxAutoOpen.js";
import {
  hasPluginReferenceUserRows,
  isSessionPluginCatalogReady,
} from "@/v4/pluginReferenceIconProjection.js";
import { shouldResyncForStaleAuthority } from "@/v4/staleAuthorityRecovery.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { createConfigCommandBarrier } from "@/v4/configCommandBarrier.js";
import { recordV4CommandAck } from "@/v4/commandAckObservability.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import type {
  ChatSearchResultHighlightRequest,
  ChatViewSummaryPanelVariant,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";
import {
  useScopedConversationTelemetryForegroundEnabled,
  useScopedConversationTelemetrySupervisor,
} from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import type { ConversationPromptTelemetrySeed } from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import { resolveSendAckSettlement } from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import { useSessionSubscriptionErrorTelemetry } from "@/v4/telemetry/useSessionSubscriptionErrorTelemetry.js";
import { useSessionOpenArmsTelemetry } from "@/v4/telemetry/useSessionOpenArmsTelemetry.js";
import {
  expandLoopTexts,
  LOOP_MAX_COUNT,
  parseV4VisibleSlashCommand,
  parseSelectionSideSlashCommand,
  type LoopParseErrorReason,
  type V4VisibleSlashCommand,
} from "@/v4/slashCommands.js";
import { useSlashCommands } from "@/hooks/useSlashCommands.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { usePendingCommandRecovery } from "@/v4/usePendingCommandRecovery.js";
import { useV4SessionQuotaBanner } from "@/v4/useV4SessionQuotaBanner.js";
import { resolveMcpUnavailableNotice } from "@/v4/mcpUnavailableBannerNotice.js";
import { shouldFocusTimelineAfterComposerSend } from "@/v4/promptScrollFocusPolicy.js";
import {
  hasChatLoadingBlockingActiveWork,
  hasChatLoadingBlockingInteraction,
} from "@/v4/chatLoadingVisibility.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { useOptionalCodingPlanUpgradeDialog } from "@/settings/CodingPlanUpgradeDialogProvider.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import type {
  OpenPlanDetailSideTabRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenWorkflowRunSideTabRequest,
  OpenWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenWorkflowActorSessionSideTabRequest,
  OpenWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  OpenWorkflowWorkspaceSideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenBackgroundBashSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenSelectionSideChatRequest,
  SyncSubagentSessionTabsRequest,
  OpenSubagentSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import {
  buildSelectionSideChatKey,
  clearSelectionSideChat,
  createSelectionSideChat,
  isSelectionSideChatBlocked,
  registerSelectionSideChatOpener,
  setSelectionSideChatBlocked,
  subscribeSelectionSideChatRuntime,
} from "@/lib/selectionSideChatRuntime.js";
import {
  normalizeSlashCommandValue,
  shouldOfferSideSlashCommand,
  type AppSlashCommand,
} from "@/slashCommandHelpers.js";
import {
  clearConversationSelectionReferenceScope,
  dispatchConversationSelectionAdd,
  type ConversationSelectionReference,
} from "@/lib/conversationSelectionReference.js";

export interface SessionPaneProps {
  paneId: string;
  sessionId: string | null;
  /** 低基数打开入口，由 pane 宿主提供；缺省仅用于兼容旧调用。 */
  openTrigger?: SessionOpenTrigger;
  rootSessionId?: string;
  /** subagent 右侧详情等观察视图：不显示 composer/input，也不发送行内编辑类命令。 */
  readOnly?: boolean;
  /** 观察视图的显式例外：允许文件摘要恢复 workspace，但不开放会话编辑能力。 */
  allowWorkspaceFileRewind?: boolean;
  /** 框选副屏：保留普通 composer/tools，但隐藏并禁止 edit/retry/fork/goal。 */
  selectionSideChat?: boolean;
  /** 主会话划词动作只投递到 Side Pane 当前激活的辅助 child。 */
  activeSelectionSideChatSessionId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  /** Prompt 模板埋点当前仅覆盖 Desktop；Web / 手机远控保留 UI 行为但不触发该事件。 */
  isDesktop?: boolean;
  provider?: ZCodeProvider;
  onSessionCreated?: (
    sessionId: string,
    recoveryIncident?: import("@/store/zcodeSessionStoreTypes.js").DraftRecoveryIncident | null,
  ) => void;
  /** T-752: navigate directly to a confirmed-missing session's existing replacement conversation. */
  onSelectReplacementSession?: (replacementSessionId: string) => void;
  /** deleteSession：删除当前会话后回到 draft（shell 起新草稿）。 */
  onSessionDeleted?: (
    recovery?: import("@/store/zcodeSessionStoreTypes.js").DraftRecoveryIncident | null,
  ) => void;
  /** 隐藏副屏的 child 已不存在时，由宿主移除对应 tab。 */
  onSelectionSideChatUnavailable?: () => void;
  /**
   * Focus 层：全局快捷键（Esc stop）与 add-to-chat 事件只路由到
   * focused pane。单 pane 消费者（V4ChatPane）缺省 true。
   */
  focused?: boolean;
  /**
   * pane 是否真实可见。分屏的非 focused pane 仍传 true；forceMount 的隐藏侧栏 tab 传 false。
   * 只影响 foreground UI telemetry，不影响 live subscription 或后台 /event/report。
   */
  telemetryVisible?: boolean;
  /** 向右拆分新 draft 窗格（叶子数达上限时宿主不下发）。 */
  onSplitRight?: () => void;
  /** 向下拆分新 draft 窗格。 */
  onSplitDown?: () => void;
  /** 关闭本窗格（仅非 primary pane 下发；关 pane ≠ 停 session）。 */
  onClosePane?: () => void;
  /** 跨 workspace pane 的归属徽标（pane workspace ≠ shell 当前 workspace 时下发）。 */
  workspaceBadge?: PaneWorkspaceBadge;
  /**
   * 草稿态 composer 上方的 contextHeader（m5：workspace 切换菜单 + Git 分支）。
   * 由 app-shell 构造下发（依赖 workspaceTabs / 远程连接回调等壳层能力）；
   * 非 primary pane 不下发（workspace 切换是壳级动作）。
   */
  draftComposerHeader?: ReactNode;
  /** 主草稿把 drop controller 提给 app shell 的标题栏；其他 pane 只在自身 surface 消费。 */
  onDropTargetControllerChange?: (controller: ConversationDropTargetController | null) => void;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeReviewSourceId?: GitChangeSourceId | null;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  activeTaskChangeSummary?: ZCodeTaskChangeSummary | null;
  summaryPanelVariantOverride?: ChatViewSummaryPanelVariant | null;
  onSummaryPanelVariantOverrideChange?: (variant: ChatViewSummaryPanelVariant | null) => void;
  onRefreshGit?: () => void;
  onOpenGitReview?: (sourceId?: GitChangeSourceId) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  onSyncSubagentSessionTabs?: (request: SyncSubagentSessionTabsRequest) => void;
  onOpenSelectionSideChat?: (request: OpenSelectionSideChatRequest) => void;
  onOpenPlanDetail?: (request: OpenScopedPlanDetailSideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  /** 通知行的产物 chip → 全尺寸查看 tab。 */
  onOpenWorkflowArtifact?: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  /** 工具卡上的子代理药丸 → transcript tab；与详情页子代理行同一个宿主处理器。 */
  onOpenWorkflowActorSession?: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  /** 工具卡上的脚本药丸 → 脚本 transcript tab；与详情页脚本行同一个宿主处理器。 */
  onOpenWorkflowWorkspace?: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  conversationFindQuery?: string;
  conversationFindActiveIndex?: number;
  conversationFindNavigationRequestId?: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
}
export class CommandRejectionError extends Error {
  readonly code?: string;
  readonly reasonCode?: string;
  readonly ackStatus: string;
  readonly commandId?: string;

  constructor(
    ack: { status: string; reasonCode?: string; message?: string; commandId?: string },
    defaultMessage: string,
  ) {
    const msg = ack.message || ack.reasonCode || defaultMessage;
    super(msg);
    this.name = "CommandRejectionError";
    this.code = ack.reasonCode;
    this.reasonCode = ack.reasonCode;
    this.ackStatus = ack.status;
    this.commandId = ack.commandId;
  }
}

function createSessionErrorKey(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): string {
  return [
    sessionId?.trim() || "draft",
    error.code,
    error.at,
    error.message,
    error.traceId ?? "",
    error.detail ?? "",
  ].join(":");
}
const EMPTY_CONVERSATION_ROWS: ConversationSnapshot["rows"]["window"] = [];
const EMPTY_PENDING_GUIDES: never[] = [];
const EMPTY_ZAICODE_RETRY_ROWS: ConversationSnapshot["rows"]["window"] = [];
const EMPTY_SUBAGENT_PROJECTION: NonNullable<ConversationSnapshot["subagents"]> = {
  revision: 0,
  childSessionIds: [],
  running: [],
  endedTotal: 0,
};

const MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES = 20;

function toComposerUiError(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): ZCodeUiError {
  return {
    code: error.code,
    message: error.message,
    ...(error.traceId ? { traceId: error.traceId } : {}),
    ...(error.detail ? { detail: error.detail } : {}),
    ...(error.underlyingErrorMessage
      ? { underlyingErrorMessage: error.underlyingErrorMessage }
      : {}),
    ...(error.underlyingErrorDetail ? { underlyingErrorDetail: error.underlyingErrorDetail } : {}),
    // V4 snapshot 已携带安全归因；此处透传归因字段，保证错误按安全归因聚类。
    ...(error.attribution ? { attribution: error.attribution } : {}),
    ...(sessionId ? { taskId: sessionId } : {}),
  };
}

function submissionConfigFromCommand(
  type: CommandType,
  payload: Record<string, unknown>,
): ComposerSubmissionConfig | null {
  const candidate =
    type === "createSession"
      ? (payload.firstInput as Record<string, unknown> | undefined)
      : type === "sendText" || type === "sendGoalCommand"
        ? payload
        : undefined;
  if (!candidate?.modelSelection || !candidate.mode) return null;
  return {
    modelSelection: candidate.modelSelection as ComposerSubmissionConfig["modelSelection"],
    mode: candidate.mode as ComposerSubmissionConfig["mode"],
    planEnabled:
      typeof candidate.planEnabled === "boolean"
        ? candidate.planEnabled
        : candidate.mode === "plan",
  };
}

function isConversationFileDrag(dataTransfer: DataTransfer): boolean {
  const types = Array.from(dataTransfer.types);
  return (
    types.includes("Files") ||
    types.includes(WORKSPACE_FILE_DRAG_MIME) ||
    Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
  );
}

// 行内编辑只有在权威队列投影里看到新文本才算完成；超时即按未落库处理。
const QUEUE_EDIT_VERIFY_TIMEOUT_MS = 4_000;

/**
 * 单 pane 竖切：订阅 → 渲染 rows → composer 发送 / stop。
 *
 * React 性能（vercel-react-best-practices）：
 * - 叶子组件（Header/Timeline/QueuePanel/InputControls/Composer/GoalBanner）均 memo；
 * - 所有回调用 useCallback 且**不依赖高频变化的 snapshot**——snapshot/composer 文本经 ref 读取，
 *   使回调在流式增量期间保持稳定引用，避免把新函数灌进 memo 子组件触发无谓重渲染；
 * - 模型表单的本地输入 state 下沉到对应子组件，输入时不牵动整个 pane。
 */
/** SRC-610:R004: the share units of a pane that is not sharing; one identity, so nothing downstream re-renders. */
const NO_SHARE_RENDER_UNITS: ReturnType<typeof buildConversationTurnRenderUnits> = [];

export function SessionPane({
  paneId,
  sessionId: rawSessionId,
  openTrigger,
  rootSessionId,
  readOnly = false,
  allowWorkspaceFileRewind = false,
  selectionSideChat = false,
  activeSelectionSideChatSessionId = null,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  isDesktop = false,
  provider,
  onSessionCreated,
  onSelectReplacementSession,
  onSessionDeleted,
  onSelectionSideChatUnavailable,
  focused = true,
  telemetryVisible = true,
  onSplitRight,
  onSplitDown,
  onClosePane,
  workspaceBadge,
  draftComposerHeader,
  onDropTargetControllerChange,
  gitSummary,
  gitDirtyFileCount,
  gitWorktreeReviewSourceId,
  gitWorktreeChangeSummary,
  activeTaskChangeSummary,
  summaryPanelVariantOverride,
  onSummaryPanelVariantOverrideChange,
  onRefreshGit,
  onOpenGitReview,
  onOpenBrowserUrl,
  onOpenAutomationsMain,
  onOpenCodeViewer,
  onAutoOpenAssistantPptx,
  onOpenFileLink,
  onOpenSubagentSession,
  onOpenBackgroundBash,
  onOpenSubagentDirectory,
  onSyncSubagentSessionTabs,
  onOpenSelectionSideChat,
  onOpenPlanDetail,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  onOpenWorkflowRunDirectory,
  onOpenWorkflowActorSession,
  onOpenWorkflowWorkspace,
  conversationFindQuery = "",
  conversationFindActiveIndex = -1,
  conversationFindNavigationRequestId = 0,
  onConversationFindMatchStateChange,
  searchResultHighlightRequest,
  onSearchResultHighlightDone,
}: SessionPaneProps) {
  const isRetired = useIsSessionRetired(rawSessionId);
  const sessionId = isRetired ? null : rawSessionId;

  useLayoutEffect(() => {
    if (isRetired && rawSessionId) {
      onSessionDeleted?.();
    }
  }, [isRetired, rawSessionId, onSessionDeleted]);
  const {
    layer,
    sendCommand,
    attachmentPut,
    attachmentRead,
    attachmentReadRange,
    onRuntimeRestart,
    onRuntimeLifecycle,
    fileChanges,
    fileRewindPreview,
  } = useV4Conversation();
  const platform = useOptionalPlatform();
  const { conversationShareService, modelSelectionService, zcodeSessionService, zcodeTaskService } =
    useServices();
  const saipen = useZaicodeSaipen(
    isZaicodeProductMode() ? workspacePath : "",
    workspaceIdentity,
    sessionId,
  );
  const autoSessionTitle = useZaicodeAutoSessionTitle();
  const activeAutoTitleSessionRef = useRef<string | null>(null);
  const autoTitleQueueRef = useRef<Promise<void>>(Promise.resolve());
  activeAutoTitleSessionRef.current = focused && autoSessionTitle && !readOnly ? sessionId : null;
  const { intl, locale } = useZCodeIntl();
  const slashCommands = useSlashCommands(workspacePath, workspaceIdentity);
  const baseWorkspaceServices = useBaseWorkspaceServices();
  const workspaceHomePath = useWorkspaceHomePath({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
  });
  // SessionPane 已位于目标 Workspace 的 ServiceProvider 内，直接订阅该 Host Service；
  // 不再从展示组件二次解析 workspace/remote 路由。
  const conversationTelemetry = useScopedConversationTelemetrySupervisor({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const conversationTelemetryForegroundEnabled = useScopedConversationTelemetryForegroundEnabled({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const conversationTelemetryForegroundOwnerRef = useRef<object>({});
  useEffect(() => {
    if (
      !conversationTelemetry ||
      !conversationTelemetryForegroundEnabled ||
      !telemetryVisible ||
      !sessionId
    ) {
      return undefined;
    }
    return conversationTelemetry.attachForeground(
      conversationTelemetryForegroundOwnerRef.current,
      sessionId,
    );
  }, [conversationTelemetry, conversationTelemetryForegroundEnabled, sessionId, telemetryVisible]);
  const [lease, setLease] = useState<SessionLease | null>(null);
  const state = useConversationProjection(lease);
  // Wave 3 C: the agent-action cues watch this session's projection and
  // emit through the Sounds table. No cue exists outside that table.
  useZaicodeActionCues(lease?.store);
  const rawSnapshot = state.snapshot;
  const isCurrentSessionLease = Boolean(
    lease && (sessionId ? lease.sessionId === sessionId : true),
  );
  const warmSnapshot = useMemo(() => {
    if (!sessionId) return null;
    return layer.getWarmSnapshot(sessionId);
  }, [layer, sessionId]);
  const snapshot =
    isCurrentSessionLease && (sessionId ? rawSnapshot?.sessionId === sessionId : true)
      ? rawSnapshot
      : sessionId && warmSnapshot?.sessionId === sessionId
        ? warmSnapshot
        : null;
  const sessionCopyTarget = useMemo(
    () =>
      sessionId
        ? {
            sessionId,
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
          }
        : null,
    [sessionId, workspacePath, workspaceIdentity, remoteSessionId],
  );
  const sessionCopyAction = useZaicodeSessionDriftCopy(
    sessionCopyTarget,
    Boolean(snapshot && snapshot.sessionId === sessionId),
  );
  useEffect(() => {
    const title = saipen?.nextAction?.trim();
    if (
      !isZaicodeProductMode() ||
      !autoSessionTitle ||
      !focused ||
      readOnly ||
      !sessionId ||
      !title
    ) {
      return;
    }
    autoTitleQueueRef.current = autoTitleQueueRef.current.then(async () => {
      if (activeAutoTitleSessionRef.current !== sessionId) return;
      const current = title;
      if (snapshot?.meta.title?.trim() === current) return;
      try {
        const meta = await zcodeTaskService.renameTask({
          taskId: sessionId,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          title: current,
        });
        useZCodeSessionStore
          .getState()
          .upsertOptimisticTaskListItem(workspacePath, meta, workspaceIdentity);
      } catch (error) {
        logger.warn("[v4-pane] SAIPEN title update failed", error);
      }
    });
  }, [
    autoSessionTitle,
    focused,
    readOnly,
    saipen?.nextAction,
    sessionId,
    snapshot?.meta.title,
    workspaceIdentity,
    workspacePath,
    zcodeTaskService,
  ]);
  const newlyCreatedSessionIdRef = useRef<string | null>(null);
  const shareDraft = useConversationShareSelectionStore((storeState) =>
    sessionId ? storeState.drafts[sessionId] : undefined,
  );
  const shareDockState = useConversationShareSelectionStore((storeState) =>
    sessionId ? storeState.dockStates[sessionId] : undefined,
  );
  const shareDock = shareDockState ?? DEFAULT_CONVERSATION_SHARE_DOCK_STATE;
  const shareTitle = shareDock.title ?? snapshot?.meta.title?.trim() ?? sessionId ?? "";
  const shareDisclosureAccepted = shareDock.disclosureAccepted;
  const sharePublishing = shareDock.publishing;
  const shareProgress = shareDock.progress;
  const shareCompletedArtifacts = shareDock.completedArtifacts;
  const shareTotalArtifacts = shareDock.totalArtifacts;
  const publishedShareUrl = shareDock.publishedShareUrl;
  const shareError = shareDock.error;
  const shareWarnings = shareDock.warnings;
  const shareActive = shareDraft?.scope === "partial";
  const shareInSelectionStage = shareActive && (shareDraft?.stage ?? "selection") === "selection";
  // 遮罩、选择面板和背景滚动锁定必须共用同一裁决，否则面板收起后遮罩会残留。
  const shareSelectionPanelVisible = resolveConversationShareSelectionPanelVisible({
    partialShareActive: shareActive,
    stage: shareDraft?.stage ?? "selection",
    view: shareDraft?.view,
  });
  const finishShare = useConversationShareSelectionStore((value) => value.finishSelection);
  const updateShareDockState = useConversationShareSelectionStore((value) => value.updateDockState);
  const goToShareConfiguration = useConversationShareSelectionStore(
    (value) => value.goToConfiguration,
  );
  const goToShareSelection = useConversationShareSelectionStore((value) => value.goToSelection);
  const syncAvailableTurns = useConversationShareSelectionStore(
    (value) => value.syncAvailableTurns,
  );
  const toggleShareRow = useConversationShareSelectionStore((value) => value.toggleRow);
  const deselectShareProductTurn = useConversationShareSelectionStore(
    (value) => value.deselectProductTurn,
  );
  const setAllShareRowsSelected = useConversationShareSelectionStore(
    (value) => value.setAllRowsSelected,
  );
  const setShareAccessMode = useConversationShareSelectionStore((value) => value.setAccessMode);
  const showShareTimeline = useConversationShareSelectionStore((value) => value.showTimeline);
  const showShareSelectionPanel = useConversationShareSelectionStore(
    (value) => value.showSelectionPanel,
  );
  const dismissShareSelectionPanel = useCallback(() => {
    if (sessionId) showShareTimeline(sessionId);
  }, [sessionId, showShareTimeline]);
  useConversationShareSelectionOutsideDismiss({
    enabled: shareSelectionPanelVisible,
    onDismiss: dismissShareSelectionPanel,
  });
  // SRC-610:R004: the share selection is the only reader of these units. They
  // were rebuilt over the whole row window on every streaming delta while
  // sharing was closed; now they are built only while a partial share is open.
  const shareRenderUnits = useMemo(
    () =>
      shareActive
        ? buildConversationTurnRenderUnits(snapshot?.rows.window ?? [])
        : NO_SHARE_RENDER_UNITS,
    [shareActive, snapshot?.rows.window],
  );
  const shareItems = useMemo(
    () =>
      buildConversationTurnNavigatorItems(shareRenderUnits, {
        assistantEmptyPreview: intl.formatMessage({
          id: "chat.turnNavigator.emptyAssistant",
        }),
        assistantRunningPreview: intl.formatMessage({
          id: "chat.turnNavigator.runningAssistant",
        }),
        userFallbackPreview: intl.formatMessage({
          id: "chat.turnNavigator.userFallback",
        }),
      }),
    [intl, shareRenderUnits],
  );
  const eligibleShareItems = useMemo(
    () => shareItems.filter((item) => !item.isRunning),
    [shareItems],
  );
  const eligibleShareRowIds = useMemo(
    () => new Set(eligibleShareItems.map((item) => item.rowId)),
    [eligibleShareItems],
  );
  useEffect(() => {
    if (!sessionId || !shareActive) return;
    const rowsById = new Map((snapshot?.rows.window ?? []).map((row) => [row.rowId, row]));
    syncAvailableTurns(
      sessionId,
      eligibleShareItems.flatMap((item) => {
        const productTurnId = rowsById.get(item.rowId)?.productTurnId;
        return productTurnId ? [{ rowId: item.rowId, productTurnId }] : [];
      }),
    );
  }, [eligibleShareItems, sessionId, shareActive, snapshot?.rows.window, syncAvailableTurns]);
  const selectedShareRowIds = useMemo(
    () =>
      new Set(
        sessionId
          ? getConversationShareSelectedRowIds(
              useConversationShareSelectionStore.getState(),
              sessionId,
            )
          : [],
      ),
    [sessionId, shareDraft],
  );
  const selectedShareProductTurnIds = useMemo(
    () =>
      sessionId
        ? getConversationShareSelectedProductTurnIds(
            useConversationShareSelectionStore.getState(),
            sessionId,
          )
        : [],
    [sessionId, shareDraft],
  );
  const sharePreflightMetaRef = useRef<{
    revision: number;
    logEpoch: string;
    capabilitiesFingerprint: string;
    supportedArtifactTypes: readonly ConversationShareAllowedArtifact[];
  }>({
    revision: 0,
    logEpoch: "",
    capabilitiesFingerprint: "",
    supportedArtifactTypes: [],
  });
  const [sharePreflightVersion, setSharePreflightVersion] = useState(0);
  const selectedShareTurnFingerprints = useMemo(
    () =>
      new Map(
        selectedShareProductTurnIds.map((productTurnId) => [
          productTurnId,
          conversationShareTurnFingerprint(
            snapshot?.rows.window ?? [],
            productTurnId,
            workspacePath,
            {
              workspaceKey: workspaceIdentity?.trim() || workspacePath,
              remoteSessionId: remoteSessionId ?? "",
              sessionId: sessionId ?? "",
              revision: snapshot?.revision,
              logEpoch: snapshot?.logEpoch,
              capabilitiesFingerprint: sharePreflightMetaRef.current.capabilitiesFingerprint,
            },
          ),
        ]),
      ),
    [
      remoteSessionId,
      selectedShareProductTurnIds,
      sessionId,
      sharePreflightVersion,
      snapshot?.logEpoch,
      snapshot?.revision,
      snapshot?.rows.window,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const eligibleShareProductTurnIds = useMemo(() => {
    const rowsById = new Map((snapshot?.rows.window ?? []).map((row) => [row.rowId, row]));
    const seen = new Set<string>();
    return eligibleShareItems.flatMap((item) => {
      const productTurnId = rowsById.get(item.rowId)?.productTurnId;
      if (!productTurnId || seen.has(productTurnId)) return [];
      seen.add(productTurnId);
      return [productTurnId];
    });
  }, [eligibleShareItems, snapshot?.rows.window]);
  const sharePreflightCacheRef = useRef(new Map<string, ConversationShareTurnPreflightResult>());
  // 传输类失败会被按 turn 缓存成阻断项，仅靠选择变化无法再次触发 RPC；
  // 重试 token 变化时清缓存并重新发起，避免一次网络抖动把用户卡死在选择阶段。
  const [sharePreflightRetryToken, setSharePreflightRetryToken] = useState(0);
  const sharePreflightScopeKey = `${workspaceIdentity?.trim() || workspacePath}\u0000${remoteSessionId ?? ""}\u0000${sessionId ?? ""}`;
  const sharePreflightScopeKeyRef = useRef<string | null>(null);
  const sharePreflightCacheKey = useCallback(
    (productTurnId: string) =>
      conversationSharePreflightCacheKey(sharePreflightScopeKey, productTurnId),
    [sharePreflightScopeKey],
  );
  const retrySharePreflight = useCallback(() => {
    for (const productTurnId of selectedShareProductTurnIds) {
      sharePreflightCacheRef.current.delete(sharePreflightCacheKey(productTurnId));
    }
    setSharePreflightRetryToken((token) => token + 1);
    setSharePreflightVersion((version) => version + 1);
  }, [selectedShareProductTurnIds, sharePreflightCacheKey]);
  const shareHydratedSessionRef = useRef<string | null>(null);
  const sharePreflight = useMemo<ConversationShareSelectionPreflightState>(() => {
    if (!shareInSelectionStage || !sessionId) {
      return { status: "idle" };
    }
    if (selectedShareProductTurnIds.length === 0) {
      return { status: "idle" };
    }
    const entries = selectedShareProductTurnIds.map((productTurnId) => {
      const entry = sharePreflightCacheRef.current.get(sharePreflightCacheKey(productTurnId));
      return entry?.turnFingerprint === selectedShareTurnFingerprints.get(productTurnId)
        ? entry
        : undefined;
    });
    if (entries.some((entry) => entry === undefined)) {
      return { status: "checking" };
    }
    const resolvedEntries = entries.filter(
      (entry): entry is ConversationShareTurnPreflightResult => entry !== undefined,
    );
    return {
      status: "ready",
      ...sharePreflightMetaRef.current,
      blockingIssues: dedupeConversationShareIssues(
        resolvedEntries.flatMap((entry) => entry.blockingIssues),
      ),
      skippableWarnings: dedupeConversationShareIssues(
        resolvedEntries.flatMap((entry) => entry.skippableWarnings),
      ),
      deferredIssues: dedupeConversationShareIssues(
        resolvedEntries.flatMap((entry) => entry.deferredIssues),
      ),
      turnResults: resolvedEntries,
    };
  }, [
    sessionId,
    selectedShareProductTurnIds,
    selectedShareTurnFingerprints,
    sharePreflightCacheKey,
    shareInSelectionStage,
    sharePreflightVersion,
  ]);

  useEffect(() => {
    if (sharePreflightScopeKeyRef.current === sharePreflightScopeKey) return;
    sharePreflightScopeKeyRef.current = sharePreflightScopeKey;
    sharePreflightCacheRef.current.clear();
    sharePreflightMetaRef.current = {
      revision: 0,
      logEpoch: "",
      capabilitiesFingerprint: "",
      supportedArtifactTypes: [],
    };
    setSharePreflightVersion((version) => version + 1);
  }, [sharePreflightScopeKey]);

  useEffect(() => {
    if (shareActive && sessionId) return;
    sharePreflightCacheRef.current.clear();
    sharePreflightMetaRef.current = {
      revision: 0,
      logEpoch: "",
      capabilitiesFingerprint: "",
      supportedArtifactTypes: [],
    };
    setSharePreflightVersion((version) => version + 1);
  }, [sessionId, shareActive]);

  useEffect(() => {
    // 预检结果按 turn 缓存：选择/取消只重新聚合当前选中项，只有首次加入或 turn fingerprint
    // 变化才触发 RPC；发布阶段仍走独立的权威 stat/read/SHA 校验，不能把这里的缓存当成最终事实。
    const requestScopeKey = sharePreflightScopeKey;
    if (!shareInSelectionStage || !sessionId || selectedShareProductTurnIds.length === 0) {
      return undefined;
    }
    const missingProductTurnIds = getMissingConversationSharePreflightTurnIds(
      sharePreflightScopeKey,
      selectedShareProductTurnIds,
      sharePreflightCacheRef.current,
      selectedShareTurnFingerprints,
    );
    if (missingProductTurnIds.length === 0) return undefined;
    const requestRows = snapshot?.rows.window ?? [];
    const timer = setTimeout(() => {
      void conversationShareService
        .preflight({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          sessionId,
          selection: {
            kind: "productTurns",
            productTurnIds: missingProductTurnIds,
          },
        })
        .then(
          (result) => {
            if (!shareActive || requestScopeKey !== sharePreflightScopeKeyRef.current) return;
            sharePreflightMetaRef.current = {
              revision: result.revision,
              logEpoch: result.logEpoch,
              capabilitiesFingerprint: result.capabilitiesFingerprint,
              supportedArtifactTypes: result.supportedArtifactTypes,
            };
            // dev 下 host 进程不随 services 重建重启，老 host 返回的结果没有
            // turnResults，直接 .map 会抛异常并被下游 catch 报成「服务端预检失败」。
            // 拆条目的降级逻辑收敛在 helper 里，见 conversationSharePreflightCache。
            const resultTurnFingerprints = new Map(
              missingProductTurnIds.map((productTurnId) => [
                productTurnId,
                conversationShareTurnFingerprint(requestRows, productTurnId, workspacePath, {
                  workspaceKey: workspaceIdentity?.trim() || workspacePath,
                  remoteSessionId: remoteSessionId ?? "",
                  sessionId,
                  revision: result.revision,
                  logEpoch: result.logEpoch,
                  capabilitiesFingerprint: result.capabilitiesFingerprint,
                }),
              ]),
            );
            const entries = buildConversationSharePreflightCacheEntries(
              result,
              missingProductTurnIds,
              resultTurnFingerprints,
            );
            for (const entry of entries) {
              sharePreflightCacheRef.current.set(
                sharePreflightCacheKey(entry.productTurnId),
                entry,
              );
            }
            setSharePreflightVersion((version) => version + 1);
          },
          (error: unknown) => {
            // 只有 RPC / 服务端真实失败才走这里；成功回调里的渲染层异常由末尾 catch 兜住，
            // 不再冒充预检结论。issues 缺失时兜底成 unknown，日志是唯一的定位入口。
            const details = getConversationShareErrorDetails(error);
            logger.warn("[v4-share] 会话分享预检失败", {
              sessionId,
              turnCount: missingProductTurnIds.length,
              name: details.name,
              kind: details.kind,
              reasonCode: details.reasonCode,
              issueCount: details.issueCount ?? 0,
              message: error instanceof Error ? error.message : String(error),
            });
            if (!shareActive || requestScopeKey !== sharePreflightScopeKeyRef.current) return;
            const issues =
              details.issues && details.issues.length > 0
                ? details.issues
                : [
                    {
                      code: resolveConversationShareFallbackIssueCode(details),
                      scope: "transport" as const,
                    },
                  ];
            for (const productTurnId of missingProductTurnIds) {
              sharePreflightCacheRef.current.set(sharePreflightCacheKey(productTurnId), {
                productTurnId,
                turnFingerprint: selectedShareTurnFingerprints.get(productTurnId),
                blockingIssues: issues,
                skippableWarnings: [],
                deferredIssues: [],
              });
            }
            setSharePreflightVersion((version) => version + 1);
          },
        )
        .catch((error: unknown) => {
          // 渲染层自身的异常：只记日志，不写进预检缓存，避免再次把前端 bug 展示成分享失败。
          logger.error("[v4-share] 会话分享预检结果处理异常", {
            sessionId,
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [
    conversationShareService,
    remoteSessionId,
    selectedShareProductTurnIds,
    selectedShareTurnFingerprints,
    sharePreflightCacheKey,
    sharePreflightRetryToken,
    sharePreflightScopeKey,
    sessionId,
    shareActive,
    shareInSelectionStage,
    snapshot?.rows.window,
    workspaceIdentity,
    workspacePath,
  ]);
  const sessionLeaseReady = lease?.sessionId === sessionId;
  const shouldMeasureExistingSessionOpen =
    sessionLeaseReady && newlyCreatedSessionIdRef.current !== sessionId;
  useSessionOpenArmsTelemetry({
    sessionId,
    snapshot,
    openTiming: sessionLeaseReady ? state.openTiming : undefined,
    rendererTiming: sessionLeaseReady ? state.rendererTiming : undefined,
    openKind: sessionLeaseReady ? lease?.openKind : undefined,
    openTrigger,
    startedAt: sessionLeaseReady ? lease?.startedAt : undefined,
    status: state.status,
    lastError: state.lastError,
    enabled: shouldMeasureExistingSessionOpen,
    readOnly,
    reporter: platform,
  });
  useEffect(() => {
    const newlyCreatedSessionId = newlyCreatedSessionIdRef.current;
    if (newlyCreatedSessionId !== null && newlyCreatedSessionId !== sessionId) {
      newlyCreatedSessionIdRef.current = null;
    }
  }, [sessionId]);
  const mobilePlanInteractionReconcileTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  useEffect(() => {
    const timers = mobilePlanInteractionReconcileTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [lease, sessionId]);
  const pluginReferenceIconsEnabled =
    isSessionPluginCatalogReady(state.status, sessionId, snapshot?.sessionId) &&
    hasPluginReferenceUserRows(snapshot?.rows.window ?? []);
  // send_result 的落定信号：用户消息真正画进对话历史。z-code 没有乐观渲染，
  // 气泡必须等投影回流出 userInput row 才出现，所以 ACK accepted 不能算发送完成。
  // 取 useEffect 而非 store 订阅回调 —— effect 在 DOM commit 之后跑，此刻气泡已在屏幕上。
  useEffect(() => {
    const rows = snapshot?.rows.window;
    if (!rows || rows.length === 0) return;
    // 不能只取最后一条 userInput：后台结果行可能紧随其后插到尾部，
    // 只看尾部会漏掉用户自己那条，误判成 render_timeout。supervisor 侧按
    // 待渲染表 O(1) 过滤，历史回填 / 切会话重载推来的老 row 不会误触发。
    for (const row of rows) {
      if (row.kind === "userInput" && row.sourceCommandId) {
        conversationTelemetry?.notifyUserInputRendered(row.sourceCommandId);
      }
    }
  }, [conversationTelemetry, snapshot]);
  const fileChangesRequestCache = useMemo(
    () => new Map<string, Promise<V4ConversationFileChangesResult>>(),
    [fileChanges, sessionId, snapshot?.logEpoch],
  );
  const [dismissedErrorKeys, setDismissedErrorKeys] = useState<readonly string[]>([]);
  const [sendSubmissionError, setSendSubmissionError] = useState<ZCodeUiError | null>(null);
  const [paneLocalSummaryPanelVariantOverride, setPaneLocalSummaryPanelVariantOverride] =
    useState<ChatViewSummaryPanelVariant | null>(null);
  const [terminalSectionOpen, setTerminalSectionOpen] = useState(false);
  const [agentSectionOpen, setAgentSectionOpen] = useState(false);
  const [workflowSectionOpen, setWorkflowSectionOpen] = useState(false);
  const [dropTargetController, setDropTargetController] =
    useState<ConversationDropTargetController | null>(null);
  const handleDropTargetControllerChange = useCallback(
    (controller: ConversationDropTargetController | null) => {
      setDropTargetController(controller);
      onDropTargetControllerChange?.(controller);
    },
    [onDropTargetControllerChange],
  );
  const readOnlyDropTargetController = useMemo<ConversationDropTargetController>(
    () => ({
      active: false,
      kind: null,
      onDragLeave: () => {},
      onDragOver: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      },
      onDrop: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [],
  );
  const effectiveDropTargetController = readOnly
    ? readOnlyDropTargetController
    : dropTargetController;

  // 稳定回调读取的最新值经 ref 透传，避免回调依赖高频变化的 snapshot/文本。
  const snapshotRef = useRef<ConversationSnapshot | null>(snapshot);
  const autoOpenedAssistantPptxKeysRef = useRef<Set<string>>(new Set());
  const assistantPreviewPptxGateRef = useRef(createAssistantPreviewPptxAutoOpenGateState());
  const [assistantPreviewPptxAutoOpenTarget, setAssistantPreviewPptxAutoOpenTarget] =
    useState<AssistantPreviewPptxAutoOpenTarget | null>(null);
  const autoLoadIncompleteTurnCursorRef = useRef<string | null>(null);
  snapshotRef.current = snapshot;
  const handleAutoOpenAssistantPptx = useCallback(
    (request: AssistantPreviewCardsAutoOpenRequest) => {
      if (!onAutoOpenAssistantPptx || request.sources.length === 0) return;
      if (autoOpenedAssistantPptxKeysRef.current.has(request.key)) return;
      autoOpenedAssistantPptxKeysRef.current.add(request.key);
      onAutoOpenAssistantPptx(request);
    },
    [onAutoOpenAssistantPptx],
  );
  const composerDraftStateRef = useRef({ hasContent: false, busy: false });
  // T-394：队列行内编辑器的目标行，以及 Host 已受理、等投影确认的那次保存。
  // composer 不参与：正文/附件/光标/模型都不在编辑器的读写范围内。
  const [queueEditTarget, setQueueEditTarget] = useState<{
    queueItemId: string;
    sessionId: string;
  } | null>(null);
  const [pendingQueueEdit, setPendingQueueEdit] = useState<{
    queueItemId: string;
    sessionId: string;
    newText: string;
  } | null>(null);
  // T-301: 正在等待 sendQueuedNow / resume ACK 的队列项。CLI promoton 持有
  // reservation，重复点击只会撞 guard.queueItemReserved；锁住按钮，ACK 回来后即清。
  const [pendingSendNowQueueItemId, setPendingSendNowQueueItemId] = useState<string | null>(null);
  const pendingSendNowQueueItemIdRef = useRef(pendingSendNowQueueItemId);
  pendingSendNowQueueItemIdRef.current = pendingSendNowQueueItemId;
  const [liveHotSwitchState, setLiveHotSwitchState] = useState<{
    requestedProvider: string | null;
    requestedModel: string | null;
    status: "idle" | "switching" | "applied" | "failed";
    error?: string;
  }>({
    requestedProvider: null,
    requestedModel: null,
    status: "idle",
  });
  // T-396: the thought picker used to be draft-only, so a live Effort change never
  // reached the runtime. Its request is tracked separately from the model switch: the
  // same-model thought path is a different command outcome and a different strip line.
  const [liveEffortSwitch, setLiveEffortSwitch] = useState<{
    /** The session the request belongs to: a new session must not inherit the old strip. */
    sessionId: string | null;
    requested: string | null;
    acknowledged: boolean;
    unsupported: boolean;
    error: string | null;
  }>({ sessionId: null, requested: null, acknowledged: false, unsupported: false, error: null });
  // A late ACK belongs to an older request; only the newest one may rewrite the strip.
  const liveEffortSwitchSeqRef = useRef(0);
  // T-396: the model picked a moment ago is not in the projection yet. An Effort pick
  // that arrives in that gap must target the pending model, not the snapshot's old one,
  // or the thought command would silently revert the model switch.
  const liveModelSwitchTargetRef = useRef<{
    sessionId: string;
    provider: string;
    model: string;
    /** Settles when the model switch has its ACK; never rejects. */
    settled: Promise<boolean>;
  } | null>(null);
  // A late model-switch ACK must not repaint the strip of a newer switch.
  const liveModelSwitchSeqRef = useRef(0);
  const timelineScrollToBottomRef = useRef<(() => void) | null>(null);
  const timelineScrollToQueryRef = useRef<
    ((target: { unitIndex: number; rowId: number }) => void) | null
  >(null);
  const conversationLayoutContainerRef = useRef<HTMLDivElement>(null);
  const hasExternalSummaryPanelVariantControl = Boolean(onSummaryPanelVariantOverrideChange);
  const effectiveSummaryPanelVariantOverride = hasExternalSummaryPanelVariantControl
    ? (summaryPanelVariantOverride ?? null)
    : paneLocalSummaryPanelVariantOverride;
  const handleSummaryPanelVariantChange = useCallback(
    (variant: ChatViewSummaryPanelVariant | null) => {
      if (onSummaryPanelVariantOverrideChange) {
        onSummaryPanelVariantOverrideChange(variant);
        return;
      }
      setPaneLocalSummaryPanelVariantOverride(variant);
    },
    [onSummaryPanelVariantOverrideChange],
  );

  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const workspaceConfigOptions = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).configOptions,
  );
  useEffect(() => {
    if (
      !sessionId ||
      snapshot?.sessionId !== sessionId ||
      !snapshot.config.provider.trim() ||
      !snapshot.config.model.trim() ||
      !workspaceConfigOptions?.length
    ) {
      return;
    }
    // Bug 原因：V4 session 配置只存在 ConversationSnapshot，legacy task 配置桶一直为空；
    // 用户从 custom model 会话新建任务时，startDraft 只能继承 workspace 默认模型。
    // 这里仅把权威配置叠到完整目录并按 task 缓存，不改变 session 或 workspace 事实源。
    useZCodeSessionStore
      .getState()
      .setTaskConfigOptions(
        workspacePath,
        sessionId,
        projectSessionConfigToTaskConfigOptions(workspaceConfigOptions, snapshot.config),
        workspaceIdentity,
      );
  }, [
    sessionId,
    snapshot?.config.mode,
    snapshot?.config.model,
    snapshot?.config.provider,
    snapshot?.config.thought,
    snapshot?.sessionId,
    workspaceConfigOptions,
    workspaceIdentity,
    workspacePath,
  ]);
  useEffect(() => {
    const scopeKey = `${workspaceKey}\u0000${sessionId ?? "draft"}`;
    const enabled = Boolean(onAutoOpenAssistantPptx && focused && sessionId);
    const result = advanceAssistantPreviewPptxAutoOpenGate(assistantPreviewPptxGateRef.current, {
      enabled,
      scopeKey,
      logEpoch: snapshot?.logEpoch,
      phase: snapshot?.control.phase,
      completedTurn: resolveLatestCompletedAssistantPreviewTurn(snapshot?.rows.window ?? []),
    });
    assistantPreviewPptxGateRef.current = result.state;
    if (result.target !== undefined) {
      setAssistantPreviewPptxAutoOpenTarget(result.target);
    }
  }, [
    focused,
    onAutoOpenAssistantPptx,
    sessionId,
    snapshot?.control.phase,
    snapshot?.logEpoch,
    snapshot?.rows.window,
    workspaceKey,
  ]);
  useEffect(() => {
    // 防止切换 workspace/session/logEpoch 后沿用旧 key；key 本身已隔离，清理仅是
    // 生命周期边界，避免长时间 workbench 中 Set 随会话数增长。
    autoOpenedAssistantPptxKeysRef.current.clear();
  }, [sessionId, snapshot?.logEpoch, workspaceKey]);
  const composerTextInsertRequest = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).composerTextInsertRequest,
  );
  const timelineBottomRequest = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).timelineBottomRequest,
  );
  const draftRuntimeInvalidationVersion = useZCodeSessionStore(
    (store) =>
      store.getWorkspaceState(workspacePath, workspaceIdentity).draftRuntimeInvalidationVersion,
  );
  const handleExternalTextInsertApplied = useCallback(
    (requestId: number) => {
      useZCodeSessionStore
        .getState()
        .clearComposerTextInsertRequest(workspacePath, requestId, workspaceIdentity);
    },
    [workspaceIdentity, workspacePath],
  );
  const composerBindingRef = useRef({ sessionId, workspaceKey });
  composerBindingRef.current = { sessionId, workspaceKey };
  const configCommandBarrier = useMemo(() => createConfigCommandBarrier(), []);
  // 软审核不是阻塞交互，不能隐藏 Composer 或禁用选区引用。
  const blockingInteractionId =
    snapshot?.pendingInteractions.find(
      (interaction) => interaction.payload.kind !== "workspaceHookReview",
    )?.interactionId ?? null;
  const selectionSideChatKey = sessionId
    ? buildSelectionSideChatKey(workspaceKey, sessionId)
    : null;
  const selectionSideActionBlocked = useSyncExternalStore(
    subscribeSelectionSideChatRuntime,
    () =>
      activeSelectionSideChatSessionId
        ? isSelectionSideChatBlocked(activeSelectionSideChatSessionId)
        : false,
    () => false,
  );
  const timelineScrollMemoryKey = buildChatSessionScrollMemoryKey({
    workspacePath,
    workspaceIdentity,
    paneId,
    sessionId,
    taskId: null,
  });

  const {
    agentStartupAllowed: draftAgentStartupAllowed,
    error: draftModelReadinessError,
    dismissError: dismissDraftModelReadinessError,
    ensureReadyForSend: ensureDraftModelReadyForSend,
    markProviderNotReady: markDraftProviderNotReady,
  } = useDraftModelReadinessGate({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    modelSelectionService,
  });

  // Composer 保存下一次 Submission 的 renderer intent；prewarm session 仅承载草稿预热。
  const {
    composerDraft,
    modelSelectionRead,
    draftConfig,
    draftConfigRef,
    resolveInitialDraftConfig,
    handleDraftSelectModel,
    handleDraftSelectThought,
    handleDraftSwitchMode,
    promoteComposerDraft,
    captureAcceptedModelSelection,
    replaceComposerDraft,
    updateComposerContent,
  } = useDraftConfigControl({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    sessionConfig: snapshot?.sessionId === sessionId ? snapshot.config : null,
    agentStartupAllowed: draftAgentStartupAllowed,
    modelSelectionService,
  });
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  const draftModelSelectionRevisionRef = useRef<number | null>(null);
  useEffect(() => {
    if (sessionId !== null) {
      draftModelSelectionRevisionRef.current = null;
      return;
    }
    const revision = modelSelectionView?.revision ?? null;
    const previousRevision = draftModelSelectionRevisionRef.current;
    draftModelSelectionRevisionRef.current = revision;
    if (
      revision === null ||
      previousRevision === null ||
      revision === previousRevision ||
      (draftConfigRef.current.provider && draftConfigRef.current.model)
    ) {
      return;
    }
    // Bug 原因：冷启动时普通 Provider 会先让草稿预热，Account Overlay 随后才进入
    // Selection View。旧预热会话冻结了早期 fallback，即使最新 View 已包含当前账号连接，
    // Renderer 也会永久停在旧模型。未发送且无显式选择的草稿不是执行事实；View 更新时
    // 回收并按最新选择事实重建，已显式选择和正式会话仍保持冻结。
    useZCodeSessionStore.getState().invalidateDraftRuntime(workspacePath, workspaceIdentity);
  }, [draftConfigRef, modelSelectionView?.revision, sessionId, workspaceIdentity, workspacePath]);
  const recommendStartPlan = useStartPlanRecommendation(modelSelectionView);
  const createSubmissionFromComposer = useCallback(
    () => createComposerSubmissionConfig(draftConfigRef.current, modelSelectionView),
    [draftConfigRef, modelSelectionView],
  );
  // T-412: the pane and the composer must agree on WHY a submission is
  // refused. A boolean cannot say which of the model-shaped reasons blocked
  // it, and the composer answered all of them with one generic sentence.
  const composerSubmissionBlock = useMemo<ComposerSubmissionBlock>(() => {
    if (sessionId !== null && (!sessionLeaseReady || state.status !== "live")) {
      return { kind: "session_not_live" };
    }
    return resolveComposerSubmissionBlock(
      draftConfig,
      modelSelectionView,
      modelSelectionRead.state.status === "ready"
        ? "ready"
        : modelSelectionRead.state.status === "loading"
          ? "loading"
          : modelSelectionRead.state.status === "error"
            ? "error"
            : "unavailable",
    );
  }, [
    draftConfig,
    modelSelectionRead.state.status,
    modelSelectionView,
    sessionLeaseReady,
    sessionId,
    state.status,
  ]);
  const codingPlanUpgradeDialog = useOptionalCodingPlanUpgradeDialog();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const promoteGroupedDraftTask = useZCodeSessionStore((state) => state.promoteGroupedDraftTask);
  // 首发 commandId 在 accepted 时已存在，也是 completion 的 message_id；不必等回复完成。
  const reportDraftCreated = useCallback(
    (createdSessionId: string, source: SessionCreateSource, messageId: string) => {
      void reportSessionCreate(platform, {
        sessionId: createdSessionId,
        messageId,
        workspacePath,
        workspaceIdentity,
        remoteSessionId,
        source,
        clientKind: isDesktop ? "desktop" : "web",
      });
    },
    [platform, workspacePath, workspaceIdentity, remoteSessionId, isDesktop],
  );
  /** T-755: durable parent id for a confirmed-missing replacement draft. */
  const draftRecoveryParentSessionId = useCallback((): string | null => {
    return (
      useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
        .draftRecoveryIncident?.originalSessionId ?? null
    );
  }, [workspacePath, workspaceIdentity]);
  const handleDraftSessionCreated = useCallback(
    (
      createdSessionId: string,
      groupedDraftTask: GroupedDraftTaskState | null | undefined,
      createSource?: SessionCreateSource,
      messageId?: string,
    ) => {
      if (messageId) {
        reportDraftCreated(
          createdSessionId,
          createSource ?? (groupedDraftTask ? "group" : "session"),
          messageId,
        );
      }
      // Bug 根因：Session 打开埋点只衡量已有 Session，但草稿首发过去会把新建/预热提升的
      // sessionId 直接交给同一 hook。预热 lease 还保留草稿期的 startedAt 与空 snapshot timing，
      // 因而把数小时闲置时间误记为 total/react。创建边界先标记本 pane 的首次绑定；离开后
      // 再次显式打开同一 Session 时标记会清除，恢复正常的已有 Session 打开测量。
      newlyCreatedSessionIdRef.current = createdSessionId;
      promoteComposerDraft(createdSessionId);
      // 只有 draft create/promote 的 accepted 边界能继承 grouped placement。
      // fork 和普通任务导航仍复用 onSessionCreated，但不会污染已有 task 的分组排序。
      if (groupedDraftTask) {
        promoteGroupedDraftTask(
          workspacePath,
          createdSessionId,
          groupedDraftTask,
          workspaceIdentity,
        );
        logger.debug("[v4-pane] grouped draft 已显式提升", {
          createdSessionId,
          draftId: groupedDraftTask.draftId,
        });
      }
      const recoveryIncident =
        useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
          .draftRecoveryIncident ?? null;
      onSessionCreated?.(createdSessionId, recoveryIncident);
    },
    [
      reportDraftCreated,
      onSessionCreated,
      promoteComposerDraft,
      promoteGroupedDraftTask,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const { settings: sharedSettings } = useSettings();
  const readPlanIdentitySnapshot = usePlanIdentitySnapshot(
    sharedSettings?.providerFamilyDomain,
    sharedSettings?.providerFamilyDomain
      ? sharedSettings.providerFamilyConnectionSelections?.[sharedSettings.providerFamilyDomain]
      : undefined,
    baseWorkspaceServices.usageStatsService,
  );
  const appFollowupMode = resolveAppFollowupMode(sharedSettings);
  const messageStreamShowReasoning = sharedSettings?.messageStreamShowReasoning ?? false;
  const messageStreamShowTodos = sharedSettings?.messageStreamShowTodos ?? false;
  const toolGroupingExploreEnabled = sharedSettings?.toolGroupingExploreEnabled ?? true;
  const toolGroupingTerminalEnabled = sharedSettings?.toolGroupingTerminalEnabled ?? true;
  const toolGroupingChangesEnabled = sharedSettings?.toolGroupingChangesEnabled ?? false;
  const snapshotSessionId = snapshot?.sessionId ?? null;
  const snapshotFollowupMode = snapshot?.config.followupMode ?? null;
  const snapshotRevision = snapshot?.revision ?? null;

  // 注入模式对齐 PermissionDialog：theme/codePreviewSettings 在宿主取 store，
  // 经稳定引用的 rowContext 下发给 memo 行组件（MessageResponse/ToolCallBlocks）。
  const theme = useZCodeStoreWithDefault((state) => state.theme, "system");
  const codePreviewSettings = useZCodeStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  // Tier 1 fork 跳转：点 child 会话的 forkNotice → 把当前 pane 原地切到父会话，复用 fork
  // 落地同款 onSessionCreated（primary→setActiveTaskId、分屏→bindPaneSession）。rowId 预留
  // Tier 2 精确滚动——当前 forkNotice.parentRowId 恒为 0 占位，此处忽略。
  const handleNavigateToRow = useCallback(
    (targetSessionId: string, _rowId: number) => {
      if (!targetSessionId || targetSessionId === sessionId) {
        return;
      }
      onSessionCreated?.(targetSessionId);
    },
    [onSessionCreated, sessionId],
  );
  const dispatchCommand = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      targetSessionId: string | null,
      baseRevision?: number,
      baseLogEpoch?: string,
      telemetrySeed?: ConversationPromptTelemetrySeed,
      onEnvelopeCreated?: (envelope: CommandEnvelope) => void,
      sessionCreateSource?: SessionCreateSource,
    ): Promise<CommandAck> => {
      const submission = submissionConfigFromCommand(type, payload);
      const acceptRecent = submission
        ? captureComposerRecentSubmission(workspacePath, submission, workspaceIdentity)
        : undefined;
      const acceptSelection =
        submission && (sessionId === null || targetSessionId === sessionId)
          ? captureAcceptedModelSelection(submission.modelSelection)
          : undefined;
      const envelope = createCommandEnvelope({
        type,
        sessionId: targetSessionId,
        payload: payload as never,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(baseLogEpoch ? { baseLogEpoch } : {}),
      });
      onEnvelopeCreated?.(envelope);
      // 必须早于第一次上行：transport error/renderer refresh 后仍有可查询线索。
      const groupedDraftTask =
        type === "createSession"
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .groupedDraftTask
          : null;
      pendingCommandRegistry.record(
        envelope,
        type === "createSession"
          ? {
              workspace: {
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              },
              ...(groupedDraftTask ? { groupedDraftTask } : {}),
              sessionCreateSource:
                sessionCreateSource ??
                useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
                  .draftCreateSource,
            }
          : undefined,
      );
      if (lease?.store && type !== "createSession") {
        lease.store.markCommandPending({
          commandId: envelope.commandId,
          type: envelope.type,
          issuedAt: envelope.issuedAt,
        });
      }
      let ack: CommandAck;
      try {
        if (telemetrySeed?.localTtft && !workspaceIdentity?.trim()) {
          envelope.ttft = getLocalTtftObserver()?.dispatch(
            telemetrySeed.localTtft,
            workspacePath,
            envelope.commandId,
            targetSessionId,
          );
        }
        // SRC-070 (B): one physical submit, one user turn. A repeat that
        // overlaps this one -- key repeat, a second click, a remounted
        // composer replaying a queued SAIPEN command -- joins this request
        // instead of putting a second turn on the wire.
        ack =
          type === "sendText" && typeof payload.text === "string"
            ? await sendUserTurnOnce(conversationUserTurnKey(targetSessionId, payload.text), () =>
                sendCommand(envelope),
              )
            : await sendCommand(envelope);
        if (telemetrySeed?.localTtft && ack.reasonCode === "guard.heldQueueConfirmationStale")
          getLocalTtftObserver()?.confirmationRetry(telemetrySeed.localTtft);
        else if (telemetrySeed?.localTtft)
          getLocalTtftObserver()?.ack(telemetrySeed.localTtft, ack.status, ack.ttftExcluded);
      } catch (error) {
        if (telemetrySeed?.localTtft)
          getLocalTtftObserver()?.exclude(telemetrySeed.localTtft, "failed");
        if (lease?.store) {
          lease.store.settleCommand(envelope.commandId);
        }
        if (isProviderNotReadyError(error)) {
          // provider_not_ready 在 Host getClient 前确定性拒绝，CLI 不可能已经
          // admission。若继续保留 renderer 恢复账本，重连 query 必然得到 unknown；即使
          // unknown 现已静默清账，也不应为确定性拒绝留下无效的恢复记录。
          pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
        }
        recordV4CommandAck({
          type,
          status: "transport-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        // 发送漏斗落定：telemetrySeed 只有真实用户发送才携带，两步式 createSession
        // 与后台任务无 seed，天然不会伪造 send_result。
        if (telemetrySeed) {
          conversationTelemetry?.settleSendResult({
            seed: telemetrySeed,
            sessionId: targetSessionId,
            commandId: envelope.commandId,
            status: "fail",
            reasonCode: isProviderNotReadyError(error) ? "provider_not_ready" : "transport_error",
          });
        }
        throw error;
      }
      pendingCommandRegistry.applyAck(envelope, ack);
      if (ack.status === "accepted") {
        acceptSelection?.();
        acceptRecent?.();
      }
      if (
        lease?.store &&
        type === "sendText" &&
        (ack.status === "accepted" || ack.status === "duplicate")
      ) {
        // ACK 只代表 CLI admission；若自己的 conversation topic 随后静默，store watchdog
        // 会在宽限期后复用同一 owned subscription 恢复权威 row/queue，不重放 command。
        lease.store.expectAcceptedInputProjection(envelope.commandId);
      }
      if (ack.status === "accepted" && telemetrySeed) {
        const acceptedSessionId =
          ack.result?.type === "createSelectionSideSession"
            ? ack.result.sessionId
            : (targetSessionId ??
              (ack.result?.type === "createSession" ? ack.result.sessionId : null));
        if (acceptedSessionId) {
          conversationTelemetry?.acceptPromptSeed({
            ...telemetrySeed,
            sessionId: acceptedSessionId,
            sourceCommandId: envelope.commandId,
            memoryEnabled: ack.memoryEnabled,
          });
        }
      }
      if (telemetrySeed) {
        // 队列二次确认的 ACK 返回 null（非终态），落定会让 first-wins 吃掉真实结果。
        const outcome = resolveSendAckSettlement(ack);
        if (outcome) {
          const settledSessionId =
            ack.result?.type === "createSelectionSideSession"
              ? ack.result.sessionId
              : (targetSessionId ??
                (ack.result?.type === "createSession" ? ack.result.sessionId : null));
          if (outcome.kind === "awaitRender") {
            // ACK 只代表 Host 收下了命令，用户气泡此刻还没画出来；
            // 等投影回流出 userInput row（或 30s 超时）再落定端到端耗时。
            conversationTelemetry?.awaitSendRender({
              seed: telemetrySeed,
              sessionId: settledSessionId,
              commandId: envelope.commandId,
              ackStatus: outcome.ackStatus,
            });
          } else {
            conversationTelemetry?.settleSendResult({
              seed: telemetrySeed,
              sessionId: settledSessionId,
              commandId: envelope.commandId,
              status: outcome.status,
              ackStatus: outcome.ackStatus,
              reasonCode: outcome.reasonCode,
            });
          }
        }
      }
      // 生产构建 renderer 日志关闭，ack 摘要写入有界调试缓冲供 e2e/现场 probe。
      recordV4CommandAck({
        type,
        status: ack.status,
        ...(ack.reasonCode ? { reasonCode: ack.reasonCode } : {}),
        revisionAtDecision: ack.revisionAtDecision,
        at: Date.now(),
      });
      if (shouldResyncForStaleAuthority(ack)) {
        // epoch/entity authority 已变化时只清 optimistic overlay 仍会继续拿旧
        // target 发命令；统一 same-sub recovery 后才能基于同代 rowId/entityId 再裁决。
        lease?.store?.recoverFromStaleAuthority();
      }
      // rejected/stale/failed 时若不 settle，optimistic overlay 会永久残留。
      if (
        lease?.store &&
        type !== "createSession" &&
        ack.status !== "accepted" &&
        ack.status !== "duplicate"
      ) {
        lease.store.settleCommand(envelope.commandId);
      }
      return ack;
    },
    [
      captureAcceptedModelSelection,
      conversationTelemetry,
      lease,
      provider,
      sendCommand,
      sessionId,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const handleFetchFileChanges = useCallback(
    (target: ConversationRowTarget, options: ConversationFileChangesRequestOptions) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          files: 0,
          additions: 0,
          deletions: 0,
          items: [],
        });
      }
      const cacheKey = JSON.stringify([
        options.cachePolicy,
        sessionId,
        current.logEpoch,
        // rewind 会在同一 logEpoch、row/entity 下把 active 切为 reverted；
        // 终态缓存必须带上这个语义版本，不能继续复用撤销前的完整 diff。
        options.cachePolicy === "in-flight"
          ? current.revision
          : (options.fileChangesState ?? "unknown"),
        target.rowId,
        target.entityId,
      ]);
      const cachedRequest = fileChangesRequestCache.get(cacheKey);
      if (cachedRequest) {
        fileChangesRequestCache.delete(cacheKey);
        fileChangesRequestCache.set(cacheKey, cachedRequest);
        return cachedRequest;
      }

      // 虚拟行卸载会丢失行内 state，复挂载后预览卡片会重复拉取包含完整
      // patch 的 fileChanges；缓存必须放在 SessionPane，才能与文件变更面板共享同一请求。
      let request: Promise<V4ConversationFileChangesResult>;
      request = fileChanges({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).then(
        (result) => {
          // 运行中成功结果仍可能只是当前 revision 的局部 diff；只共享
          // in-flight Promise，settled 后删除，避免最终卡片复用早期结果。
          if (
            options.cachePolicy === "in-flight" &&
            fileChangesRequestCache.get(cacheKey) === request
          ) {
            fileChangesRequestCache.delete(cacheKey);
          }
          return result;
        },
        (error: unknown) => {
          // 失败不能污染后续重试；仅删除当前 Promise，避免旧请求误删同 key 的新请求。
          if (fileChangesRequestCache.get(cacheKey) === request) {
            fileChangesRequestCache.delete(cacheKey);
          }
          if (shouldResyncForStaleAuthority(error)) {
            lease?.store?.recoverFromStaleAuthority();
          }
          throw error;
        },
      );
      fileChangesRequestCache.set(cacheKey, request);
      while (fileChangesRequestCache.size > MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES) {
        const oldestKey = fileChangesRequestCache.keys().next().value;
        if (oldestKey === undefined) break;
        fileChangesRequestCache.delete(oldestKey);
      }
      return request;
    },
    [fileChanges, fileChangesRequestCache, lease, sessionId],
  );

  const handlePreviewFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          canApply: false,
          safeFiles: [],
          unsafeFiles: [],
          ignoredFiles: [],
        });
      }
      return fileRewindPreview({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).catch((error: unknown) => {
        if (shouldResyncForStaleAuthority(error)) {
          lease?.store?.recoverFromStaleAuthority();
        }
        throw error;
      });
    },
    [fileRewindPreview, lease, sessionId],
  );

  const handleApplyFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        throw new Error("Cannot apply file rewind without an active session revision");
      }
      return dispatchCommand(
        "applyFileRewind",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
    },
    [dispatchCommand, sessionId],
  );

  const handleOpenSubagentSession = useCallback(
    (request: OpenSubagentSideTabRequest) => {
      onOpenSubagentSession?.({
        ...request,
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.parentSessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenSubagentSession, remoteSessionId, rootSessionId, workspaceIdentity, workspacePath],
  );
  const handleOpenSubagentDirectory = useCallback(
    (request: import("@/lib/workspaceSidePane.js").OpenSubagentDirectorySideTabRequest) => {
      onOpenSubagentDirectory?.({
        ...request,
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.parentSessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenSubagentDirectory, remoteSessionId, rootSessionId, workspaceIdentity, workspacePath],
  );
  const handleOpenPlanDetail = useCallback(
    (request: OpenPlanDetailSideTabRequest) => {
      onOpenPlanDetail?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenPlanDetail, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 与 plan-detail 完全同构：卡片只发意图（runId + toolCallId + 展示名），
  // 会话与 workspace 身份一律由宿主（这里）补齐，卡片不感知 scope。
  const handleOpenWorkflowRun = useCallback(
    (request: OpenWorkflowRunSideTabRequest) => {
      onOpenWorkflowRun?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowRun, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 药丸 → 子代理 transcript：与 plan-detail / workflow-run 同构，卡片只交出实例身份，scope 在这里补。
  const handleOpenWorkflowActorSession = useCallback(
    (request: OpenWorkflowActorSessionSideTabRequest) => {
      onOpenWorkflowActorSession?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowActorSession, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 脚本药丸同构：卡片交出 run + 发起行 + 阶段，scope 在这里补。
  const handleOpenWorkflowWorkspace = useCallback(
    (request: OpenWorkflowWorkspaceSideTabRequest) => {
      onOpenWorkflowWorkspace?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowWorkspace, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 产物 chip 与 run 详情同构：卡片/通知行只发意图，scope 由这里补齐。
  const handleOpenWorkflowArtifact = useCallback(
    (request: OpenWorkflowArtifactSideTabRequest) => {
      onOpenWorkflowArtifact?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowArtifact, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 工具卡 → workflow run 的关联表。权威来源是 workflowRuns 投影里每条 run 的 toolCallId
  // （schema 注释就写着它是「工具卡 → 详情页的关联键」）；工具行自己的 output 在 v4 下
  // 只剩 formatCreateWorkflowModelContent 挑出的那句散文，结构化字段拿不到。
  //
  // 值不只是 runId：run 态的卡片本身要渲染状态词与步数，所以联接一次就把摘要算完
  // （计数规则见 buildWorkflowRunByToolCallId，它的单测穷举 settled / observed 语义）。
  // 重启后投影不再为空：CLI 冷物化把 journal 回放进同一个 reducer，
  // 卡片 join 只读投影，不再合并发现查询。发现查询在这里只剩一个用途——
  //
  // `limit` 与 `refreshKey` 服务的是任务列表那条「已结束的工作流 · N」页脚行：
  // - 深度取 run 目录页的同一个常量，否则页脚行的计数与页面上的行会是两套口径；
  // - 触发器取**同一个派生函数**（run 数 + 已结算数），所以页脚行与它开出来的目录页新鲜度一致；
  //   接投影的 `revision` 则会把一次分页读变成一条跟着节点事件走的流。
  const workflowRunJournalSummaries = useWorkflowRunJournalSummaries({
    sessionId,
    // Bug 根因（2026-08-24 实测）：嵌套只读 transcript（dwf actor / subagent）也是 SessionPane，
    // 无差别发这条查询等于拿子会话 id 去问一条按**父会话**建键的 journal；CLI 的冷会话前置
    // 随即为正在运行的 detached actor 会话物化第二个 runtime（幽灵），双写事件日志，
    // 直播冻结在「已工作 xx 秒」。只读 pane 也不消费 join 回退与任务列表页脚，直接关掉。
    enabled: !readOnly,
    live: state.status === "live",
    limit: WORKFLOW_RUN_DIRECTORY_LIMIT,
    refreshKey: workflowRunDirectoryRefreshKey(snapshot?.workflowRuns?.runs),
  });
  const endedWorkflowRunCount = useMemo(
    () => countEndedWorkflowRuns(workflowRunJournalSummaries),
    [workflowRunJournalSummaries],
  );
  const workflowRunByToolCallId = useMemo(
    () => buildWorkflowRunByToolCallId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // runId 键的同源表：ResumeWorkflowRun 工具行的联接入口（display 带 runId，投影的
  // toolCallId 跨 resume 沿用原始 CreateWorkflow 行，resume 行按 toolCallId 查不到）。
  const workflowRunByRunId = useMemo(
    () => buildWorkflowRunByRunId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // 发起 toolCallId → 静态图：图是 run 的属性，
  // 三种来源的轮尾 run 卡都到这一张表取图。行窗口一遍建成，随窗口重建。
  const workflowGraphByToolCallId = useMemo(
    () => buildWorkflowGraphByToolCallId(snapshot?.rows.window),
    [snapshot?.rows.window],
  );
  // 工作流工具行 → 草稿位置：稿号与
  // 「后面还有更新的一稿」都只能从行序读出，行窗口一遍建成，随窗口重建。
  const workflowDraftByToolCallId = useMemo(
    () => buildWorkflowDraftByToolCallId(snapshot?.rows.window),
    [snapshot?.rows.window],
  );
  // Workflow 通知 manifest 的升级条目 Waiting→Answered 联查表（runId → 停驻 qid 集合）。
  const workflowRunPendingQuestionsByRunId = useMemo(
    () => buildWorkflowRunPendingQuestionsByRunId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // 详情页入口（面板 Workflows 分区的行）。行只把「打开哪个 run」交出来（runId + toolCallId），
  // 会话与 workspace 身份照旧由这里补齐——与工具卡走的是同一个 handler，不存在第二条打开路径。
  const handleOpenWorkflowRunFromPanel = useCallback(
    (target: ConversationStatusPanelWorkflowRunTarget) => {
      if (!sessionId) return;
      handleOpenWorkflowRun({ ...target, parentSessionId: sessionId });
    },
    [handleOpenWorkflowRun, sessionId],
  );
  // run 目录页的入口（同一条页脚行）。同样只补 scope，不在这里多造一条打开路径。
  const handleOpenWorkflowRunDirectoryFromPanel = useCallback(
    (request: OpenWorkflowRunDirectorySideTabRequest) => {
      onOpenWorkflowRunDirectory?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowRunDirectory, remoteSessionId, workspaceIdentity, workspacePath],
  );
  const handleAddSelectionToCurrentTask = useCallback(
    (reference: ConversationSelectionReference) => {
      if (!sessionId) return;
      dispatchConversationSelectionAdd({
        targetSessionId: sessionId,
        workspaceKey,
        reference,
      });
    },
    [sessionId, workspaceKey],
  );
  const handleOpenSelectionSideConversation = useCallback(
    async (reference?: ConversationSelectionReference, forceNew = false) => {
      if (!sessionId || !selectionSideChatKey || !onOpenSelectionSideChat) return;
      try {
        let targetChildSessionId = reference && !forceNew ? activeSelectionSideChatSessionId : null;
        let replacesChildSessionId: string | undefined;
        if (targetChildSessionId) {
          try {
            await zcodeSessionService.readSession({
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              sessionId: targetChildSessionId,
              messageLimit: 1,
            });
          } catch (error) {
            if (!String(error).includes("sessionNotFound")) throw error;
            // 多开后 tab id 包含 child，旧单例实现依靠新 child 覆盖同一个父 tab
            // 来移除失效项已不成立。这里显式携带 replacesChildSessionId，让宿主原子删旧开新。
            replacesChildSessionId = targetChildSessionId;
            clearSelectionSideChat(targetChildSessionId);
            clearConversationSelectionReferenceScope(targetChildSessionId, workspaceKey);
            targetChildSessionId = null;
          }
        }

        if (targetChildSessionId) {
          onOpenSelectionSideChat({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
            parentSessionId: sessionId,
            childSessionId: targetChildSessionId,
          });
          if (reference) {
            dispatchConversationSelectionAdd({
              targetSessionId: targetChildSessionId,
              workspaceKey,
              reference,
            });
          }
          return;
        }

        const childSessionId = await createSelectionSideChat(selectionSideChatKey, async () => {
          const ack = await dispatchCommand("createSelectionSideSession", {}, sessionId);
          if (
            (ack.status !== "accepted" && ack.status !== "duplicate") ||
            ack.result?.type !== "createSelectionSideSession"
          ) {
            throw new Error(ack.reasonCode ?? "createSelectionSideSession 被拒绝");
          }
          return ack.result.sessionId;
        });
        onOpenSelectionSideChat({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          parentSessionId: sessionId,
          childSessionId,
          ...(replacesChildSessionId ? { replacesChildSessionId } : {}),
        });
        if (reference) {
          dispatchConversationSelectionAdd({
            targetSessionId: childSessionId,
            workspaceKey,
            reference,
          });
        }
      } catch (error) {
        logger.warn("[v4-pane] 创建框选副屏会话失败", {
          error: error instanceof Error ? error.message : String(error),
          parentSessionId: sessionId,
          workspaceKey,
        });
      }
    },
    [
      activeSelectionSideChatSessionId,
      dispatchCommand,
      onOpenSelectionSideChat,
      remoteSessionId,
      selectionSideChatKey,
      sessionId,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
      zcodeSessionService,
    ],
  );

  const handleOpenSelectionSideConversationWithPrompt = useCallback(
    async (text: string, telemetrySeed?: ConversationPromptTelemetrySeed): Promise<boolean> => {
      if (!sessionId || !selectionSideChatKey || !onOpenSelectionSideChat) {
        throw new Error("selection side chat is unavailable");
      }
      const inherited = resolveSelectionSideInheritedModel(
        snapshotRef.current?.config,
        modelSelectionView,
      );
      const chosen = inherited ? await recommendStartPlan(inherited) : undefined;
      if (chosen === null) return false;
      const modelSelection = chosen && chosen !== inherited ? chosen : undefined;
      // 参数命令每次都是新 child；同一条文本在 ACK 未回时重试仍复用 pending，
      // 不同文本则不能与 bare `/side` 或另一条 prompt 合并。
      const pendingKey = `${selectionSideChatKey}\u0000prompt\u0000${text}`;
      const childSessionId = await createSelectionSideChat(pendingKey, async () => {
        const ack = await dispatchCommand(
          "createSelectionSideSession",
          { firstInput: { text, ...(modelSelection ? { modelSelection } : {}) } },
          sessionId,
          undefined,
          undefined,
          telemetrySeed,
        );
        if (
          (ack.status !== "accepted" && ack.status !== "duplicate") ||
          ack.result?.type !== "createSelectionSideSession"
        ) {
          throw new Error(ack.reasonCode ?? "createSelectionSideSession 被拒绝");
        }
        return ack.result.sessionId;
      });
      onOpenSelectionSideChat({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        parentSessionId: sessionId,
        childSessionId,
      });
      return true;
    },
    [
      dispatchCommand,
      modelSelectionView,
      recommendStartPlan,
      onOpenSelectionSideChat,
      remoteSessionId,
      selectionSideChatKey,
      sessionId,
      workspaceIdentity,
      workspacePath,
    ],
  );

  useEffect(() => {
    if (
      !selectionSideChatKey ||
      !sessionId ||
      readOnly ||
      selectionSideChat ||
      !onOpenSelectionSideChat
    ) {
      return;
    }

    // Side Pane 固定入口没有会话 Provider；这里只注册主 pane 已有的命令编排能力。
    // 父会话即使处于 Permission/AskUser 等阻塞态也保持注册，直接入口仍可创建/激活副屏。
    return registerSelectionSideChatOpener(
      selectionSideChatKey,
      // 合并时曾丢弃 reference，导致 Markdown 入口只建空白副屏；复用现有引用路由。
      (reference) => handleOpenSelectionSideConversation(reference, !reference),
      focused,
      Boolean(blockingInteractionId) || selectionSideActionBlocked,
    );
  }, [
    blockingInteractionId,
    selectionSideActionBlocked,
    focused,
    handleOpenSelectionSideConversation,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    selectionSideChatKey,
    sessionId,
  ]);

  const cliSlashCommandNames = useMemo(
    () =>
      new Set(
        (slashCommands ?? []).map((command) =>
          normalizeSlashCommandValue(command.name).toLowerCase(),
        ),
      ),
    [slashCommands],
  );
  const availableSelectionSideSlashCommandNames = useMemo(
    () => ["side", "btw"].filter((name) => !cliSlashCommandNames.has(name)),
    [cliSlashCommandNames],
  );

  // `/side` App 层斜杠命令。命令目录仍以 CLI catalog 为权威，这里只在渲染层
  // 按门禁注入"选中即打开辅助对话"的本地命令；草稿态（无父 session 可挂 child）、
  // 辅助对话自身、只读与手机 viewport 均不提供。
  //
  // `/a3` 走同一条通道（Wave 5）：它是"选中即执行"的本地命令，不插入 mention、
  // 不发送消息，所以一次 `/a3` 只可能开始一个 Quick3 campaign，不可能变成一条
  // 聊天消息。它按项目而不是按 session 门禁，所以草稿态同样可用。
  const appSlashCommands = useMemo<AppSlashCommand[] | undefined>(() => {
    const commands: AppSlashCommand[] = [];
    if (
      sessionId &&
      onOpenSelectionSideChat &&
      shouldOfferSideSlashCommand({
        isDraft: sessionId === null,
        selectionSideChat,
        readOnly,
        isMobileViewport: false,
      })
    ) {
      const openNewSelectionSideChat = () => {
        void handleOpenSelectionSideConversation(undefined, true);
      };
      // 关键词固定同时包含中英文别名，任一 locale 下输入 side / btw / 辅助 都能搜到。
      // `/btw` 是 `/side` 的等价别名，适配不同用户输入习惯，面板中各自独立展示。
      const sharedKeywords = ["side", "btw", "side chat", "auxiliary", "辅助对话", "辅助", "侧边"];
      const description = intl.formatMessage({ id: "chat.slash.app.side.description" });
      commands.push(
        { value: "side", description, keywords: sharedKeywords, run: openNewSelectionSideChat },
        { value: "btw", description, keywords: sharedKeywords, run: openNewSelectionSideChat },
      );
    }
    if (workspacePath && !readOnly) {
      const a3 = buildZaicodeA3Command({
        workspaceKey: workspaceIdentity ?? workspacePath,
        workspacePath,
        projectName: "",
      });
      commands.push(a3);
    }
    if (!readOnly && !selectionSideChat) {
      // `/loop` 是唯一例外通道：它不是"选中即执行"，而是把 `/loop <n> "<text>"`
      // 模板播种进编辑器，操作者补上次数与文本后按普通提交发送；展开在
      // dispatchSendTextAfterConfig 的普通 sendText 准入处完成（见 loopTexts）。
      // selectionSideChat（辅助对话）自身不提供，与 /side 同门禁。
      commands.push({
        value: "loop",
        description: intl.formatMessage({ id: "chat.slash.app.loop.description" }),
        keywords: ["loop", "repeat", "повтор", "цикл"],
        run: () => {
          window.dispatchEvent(
            new CustomEvent("zaicode:composer-seed-loop", {
              detail: { workspacePath, workspaceIdentity: workspaceIdentity ?? null },
            }),
          );
        },
      });
      // T-828: seeded too, so that a focus can be typed before it goes.
      commands.push({
        value: "nighthunt",
        description: intl.formatMessage({ id: "chat.slash.app.nighthunt.description" }),
        keywords: ["nighthunt", "night", "hunt", "ночь", "охота"],
        run: () => {
          window.dispatchEvent(
            new CustomEvent("zaicode:composer-seed-loop", {
              detail: {
                workspacePath,
                workspaceIdentity: workspaceIdentity ?? null,
                seed: `${ZAICODE_NIGHT_HUNT_COMMAND} `,
              },
            }),
          );
        },
      });
    }
    const offered = commands.filter((command) => !cliSlashCommandNames.has(command.value));
    return offered.length > 0 ? offered : undefined;
  }, [
    cliSlashCommandNames,
    handleOpenSelectionSideConversation,
    intl,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    sessionId,
    workspaceIdentity,
    workspacePath,
  ]);

  const chatLoadingBlockedByInteraction = hasChatLoadingBlockingInteraction(
    snapshot?.pendingInteractions ?? [],
  );
  const chatLoadingBlockedByActiveWork = hasChatLoadingBlockingActiveWork(
    snapshot?.control.activeWorks ?? [],
  );
  // 子智能体详情的会话内容仍只读；文件撤销恢复的是 workspace，必须作为独立能力判断。
  const workspaceFileRewindEnabled = !readOnly || allowWorkspaceFileRewind;
  // cancelBackgroundWork：启动卡 / 后台任务卡的「取消」入口。定义在 rowContext memo 之前，
  // 供其绑定（onOpenWorkflowRun 同样在 memo 前定义）；只读模式下不下发（与 4213 处一致）。
  const handleCancelBackgroundWork = useCallback(
    (workId: string) => {
      if (!sessionId) return;
      void dispatchCommand("cancelBackgroundWork", { workId }, sessionId).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(
            `[v4-pane] cancelBackgroundWork 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // 动态工作流灰度快照：只读 store，
  // 取数在 Root 里做一次。未就绪时 enabled 为 false，按未命中处理。
  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();

  // resumeWorkflowRun：工具卡页脚的 Resume。与详情页
  // 同一条 v4 命令，不携 baseRevision；`name` 喂恢复后完成通知的主题。
  const handleResumeWorkflowRun = useCallback(
    (workId: string, name?: string) => {
      if (!sessionId) return;
      void dispatchCommand(
        "resumeWorkflowRun",
        { workId, ...(name ? { name } : {}) },
        sessionId,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] resumeWorkflowRun 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // amendWorkflowRunSettings：run 卡的「配置」。回 ACK 给弹层——拒绝理由画在弹层里，不是控制台的一行 warn。门与 Resume 相同。
  const handleAmendWorkflowRunSettings = useCallback(
    (workId: string, change: WorkflowRunSettingsChange): Promise<CommandAck> =>
      dispatchCommand("amendWorkflowRunSettings", { workId, ...change }, sessionId),
    [dispatchCommand, sessionId],
  );
  const workflowSessionModel = useMemo(
    () => workflowSessionModelOf(snapshot?.sessionId === sessionId ? snapshot?.config : undefined),
    [sessionId, snapshot?.config, snapshot?.sessionId],
  );

  const rowContext = useMemo<ConversationRowRenderContext>(
    () => ({
      readMessageHostNow: layer.readHostNow,
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      workspaceRemoteSessionId: remoteSessionId ?? undefined,
      modelSelectionView,
      logEpoch: snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId: rootSessionId ?? sessionId,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      messageStreamShowReasoning,
      messageStreamShowTodos,
      toolGroupingExploreEnabled,
      toolGroupingTerminalEnabled,
      toolGroupingChangesEnabled,
      onNavigateToRow: handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      onAutoOpenAssistantPptx: handleAutoOpenAssistantPptx,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSubagentSession: onOpenSubagentSession ? handleOpenSubagentSession : undefined,
      onOpenPlanDetail: onOpenPlanDetail ? handleOpenPlanDetail : undefined,
      onOpenWorkflowRun: onOpenWorkflowRun ? handleOpenWorkflowRun : undefined,
      onOpenWorkflowActor: onOpenWorkflowActorSession ? handleOpenWorkflowActorSession : undefined,
      onOpenWorkflowWorkspace: onOpenWorkflowWorkspace ? handleOpenWorkflowWorkspace : undefined,
      onOpenWorkflowArtifact: onOpenWorkflowArtifact ? handleOpenWorkflowArtifact : undefined,
      onCancelBackgroundWork: readOnly ? undefined : handleCancelBackgroundWork,
      // Resume 进入会话上下文的唯一供给点；灰度与只读两道门都在 resolveWorkflowResumeHandler 里，
      // 断在这里等于工具卡页脚与摘要卡的按钮一起消失。
      onResumeWorkflowRun: resolveWorkflowResumeHandler({
        readOnly,
        dynamicWorkflowEnabled,
        handler: handleResumeWorkflowRun,
      }),
      onAmendWorkflowRunSettings: sessionId
        ? resolveWorkflowResumeHandler({
            readOnly,
            dynamicWorkflowEnabled,
            handler: handleAmendWorkflowRunSettings,
          })
        : undefined,
      ...(workflowSessionModel === undefined ? {} : { workflowSessionModel }),
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowDraftByToolCallId,
      fetchFileChanges: handleFetchFileChanges,
      previewFileRewind: workspaceFileRewindEnabled ? handlePreviewFileRewind : undefined,
      applyFileRewind: workspaceFileRewindEnabled ? handleApplyFileRewind : undefined,
      readAttachment: attachmentRead,
      readAttachmentRange: attachmentReadRange,
    }),
    [
      layer,
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      remoteSessionId,
      modelSelectionView,
      snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      messageStreamShowReasoning,
      messageStreamShowTodos,
      toolGroupingExploreEnabled,
      toolGroupingTerminalEnabled,
      toolGroupingChangesEnabled,
      handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      handleAutoOpenAssistantPptx,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSubagentSession,
      handleOpenSubagentSession,
      onOpenPlanDetail,
      handleOpenPlanDetail,
      onOpenWorkflowRun,
      handleOpenWorkflowRun,
      onOpenWorkflowActorSession,
      handleOpenWorkflowActorSession,
      onOpenWorkflowWorkspace,
      handleOpenWorkflowWorkspace,
      onOpenWorkflowArtifact,
      handleOpenWorkflowArtifact,
      readOnly,
      handleCancelBackgroundWork,
      dynamicWorkflowEnabled,
      handleResumeWorkflowRun,
      handleAmendWorkflowRunSettings,
      workflowSessionModel,
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowDraftByToolCallId,
      workspaceFileRewindEnabled,
      handleFetchFileChanges,
      handlePreviewFileRewind,
      handleApplyFileRewind,
      attachmentRead,
      attachmentReadRange,
    ],
  );

  // ── 草稿态 v4 draft session 预热（m5）──
  // pane 未绑定会话时后台建 phase=draft 会话作预热载体：配置写 CAS 直达、首发复用。
  // 对外绑定语义不变（shell activeTaskId 仍 null），预热会话只是 pane 内部 effective 订阅目标。
  const { binding: prewarmBinding } = useDraftSessionPrewarm({
    enabled: sessionId === null && draftAgentStartupAllowed,
    workspaceKey,
    paneId,
    invalidationVersion: draftRuntimeInvalidationVersion,
    // SessionDataLayer 来自 workspace connection registry：同 transport generation 的 pane/remount
    // 共享 identity；provider wrapper 重建产生的新 sendCommand 函数不能误判为 transport 换代。
    transportIdentity: layer,
    dispatchCommand,
    // 预热会话只消费当前 Root Composer Draft 的一次性初始化结果。
    resolveInitialConfig: resolveInitialDraftConfig,
  });
  const prewarmBindingRef = useRef(prewarmBinding);
  prewarmBindingRef.current = prewarmBinding;
  const prewarmSessionId = prewarmBinding?.sessionId ?? null;
  // runtime 换代（CUA Helper 就绪、liveness 恢复等触发 workspace-dispose）会冲掉草稿态尚未
  // 持久化的预热会话。重建期间禁止发送，否则附件会挂在已消失的会话上（sessionNotFound）。
  const { rebuilding: draftRuntimeRebuilding } = useDraftRuntimeRebuildGate({
    enabled: sessionId === null,
    onRuntimeRestart,
    onRuntimeLifecycle,
    prewarmSessionId,
    workspaceIdentity,
    workspacePath,
  });
  const ensureDraftPrewarmConfigBeforeSendRef = useRef<(targetSessionId: string) => Promise<void>>(
    async () => undefined,
  );
  const effectiveSessionId = sessionId ?? prewarmSessionId;
  const showModelChangeNotice = useCallback(
    (sourceModel: ModelSelectionSource | null, targetModel: ModelSelectionSource) => {
      // Bug 原因：草稿尚未形成实际会话，模型选择本身已经在 composer 中可见；
      // 若此时重复弹出切换结果，会把初始化或 prewarm fallback 误报成一次会话内切换。
      if (sessionId === null) {
        return;
      }

      const fromProviderId = sourceModel?.provider ?? "";
      const fromModelId = sourceModel?.model ?? "";
      const providerChanged = Boolean(
        fromProviderId && targetModel.provider && fromProviderId !== targetModel.provider,
      );
      if (
        !fromModelId ||
        !targetModel.model ||
        (fromModelId === targetModel.model && !providerChanged)
      ) {
        return;
      }

      const fromProvider = resolveProviderLabel(fromProviderId, modelSelectionView);
      const toProvider = resolveProviderLabel(targetModel.provider, modelSelectionView);
      const fromModel = formatModelChangeLabel(fromProviderId, fromProvider, fromModelId, intl);
      const toModel = formatModelChangeLabel(
        targetModel.provider,
        toProvider,
        targetModel.model,
        intl,
      );
      toast(intl.formatMessage({ id: "chat.modelChangeNotice.changed" }, { fromModel, toModel }));
    },
    [intl, modelSelectionView, sessionId],
  );

  const handleOnlineModelTransition = useCallback(
    (
      subscribedSessionId: string,
      _store: SessionLease["store"],
      transition: SessionModelTransition,
    ) => {
      if (!focused || subscribedSessionId !== effectiveSessionId) return;
      // Bug 原因：自动 fallback 的提示与偏好晋升过去分别由 online 事件和任意
      // snapshot 差异驱动，recovery/历史投影可能静默改写下一草稿。现在两者都只
      // 消费 store 已按 deliveryKind 去重后的同一 realtime online 事件。
      showModelChangeNotice(transition.from, transition.to);
    },
    [
      effectiveSessionId,
      focused,
      provider,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );
  const onlineModelTransitionHandlerRef = useRef(handleOnlineModelTransition);
  useLayoutEffect(() => {
    onlineModelTransitionHandlerRef.current = handleOnlineModelTransition;
  }, [handleOnlineModelTransition]);

  const recoverableCommands = usePendingCommandRecovery({
    layer,
    sessionId: effectiveSessionId,
    snapshot,
    status: state.status,
    subscriptionId: state.subscriptionId,
    workspacePath,
    workspaceIdentity,
  });

  useEffect(() => {
    if (!effectiveSessionId) {
      setLease(null);
      return;
    }
    if (isSessionRetired(effectiveSessionId)) {
      setLease(null);
      onSessionDeleted?.();
      return;
    }
    let nextLease: SessionLease;
    try {
      nextLease = layer.acquire(effectiveSessionId);
    } catch (err) {
      if (isRetiredSessionError(err)) {
        setLease(null);
        onSessionDeleted?.();
        return;
      }
      throw err;
    }
    // Bug 原因：acquire 会立即启动 connect，activation 可能在下一轮 effect 前释放
    // 一次性 online 帧；必须在 acquire 返回后同步监听，不能靠 snapshot 重放补偿。
    const offOnlineModelTransition = nextLease.store.onOnlineModelTransition((transition) => {
      onlineModelTransitionHandlerRef.current(effectiveSessionId, nextLease.store, transition);
    });
    setLease(nextLease);
    return () => {
      offOnlineModelTransition();
      nextLease.release();
    };
  }, [layer, effectiveSessionId, onSessionDeleted]);

  useEffect(() => {
    if (!sessionId || !lease || snapshot?.sessionId !== sessionId) return;
    void lease.store.refreshPlans();
  }, [lease, sessionId, snapshot?.sessionId, state.planDirectoryRevision]);

  // 预热会话订阅失败（CLI 重启内存会话消失等）→ 丢弃回落无预热路径，不进错误 UI。
  useEffect(() => {
    if (sessionId === null && prewarmBinding && state.status === "error") {
      logger.warn("[v4-draft-prewarm] 预热会话订阅失败，丢弃回落", {
        prewarmSessionId: prewarmBinding.sessionId,
        lastError: state.lastError ?? null,
      });
      prewarmBinding.discard();
    }
  }, [prewarmBinding, sessionId, state.lastError, state.status]);

  useEffect(() => {
    if (
      !selectionSideChat ||
      state.status !== "error" ||
      !state.lastError?.includes("sessionNotFound")
    ) {
      return;
    }
    // 副屏是临时 UI 绑定；持久 child 丢失后清 tab，下一次框选按父会话重建。
    onSelectionSideChatUnavailable?.();
  }, [onSelectionSideChatUnavailable, selectionSideChat, state.lastError, state.status]);

  const settleCurrentQueueInputs = useCallback((targetSessionId: string) => {
    const current = snapshotRef.current;
    if (!current || current.sessionId !== targetSessionId) return;
    for (const item of current.queue.items) {
      pendingCommandRegistry.settle(targetSessionId, item.sourceCommandId);
    }
  }, []);

  const dispatchSlashCommand = useCallback(
    async (
      command: V4VisibleSlashCommand,
      targetSessionId: string,
      baseRevision: number | undefined,
      heldQueueDisposition: "clearQueueAndSend" | "keepQueueAndSend" | undefined,
      expectedHeldQueueItemIds?: readonly string[],
      submission?: ComposerSubmissionConfig,
      onAccepted?: (messageId: string) => void,
    ): Promise<boolean | "confirmationRequired"> => {
      let type: CommandType | null = null;
      let payload: Record<string, unknown> = {};
      // compact 是可排队 input command，不走 CAS；resumeGoal 仍是 CAS。
      let withBaseRevision = false;
      const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
      const compactExpectedToQueue =
        command.kind === "compact" &&
        currentRoutingMode !== undefined &&
        currentRoutingMode !== "startNow";
      switch (command.kind) {
        case "compact":
          type = "compact";
          break;
        case "sendGoalCommand":
          type = "sendGoalCommand";
          // 人工合并曾让 /goal 在准备完成后重新读取 Composer，覆盖点击时已冻结的档位。
          // 与 sendText 一样沿用本次 Submission；后续菜单修改只影响下一次发送。
          if (!submission) return false;
          payload = {
            text: command.objective,
            displayText: command.displayText,
            ...submission,
            ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
            ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          };
          break;
        case "resumeGoal":
          type = "resumeGoal";
          withBaseRevision = true;
          break;
        case "emptyGoal":
          logger.warn("[v4-pane] /goal 需要目标文本");
          return true;
        case "unsupportedGoal":
          logger.warn(`[v4-pane] 暂不支持 /goal ${command.action}`);
          return true;
        default:
          return false;
      }
      if (withBaseRevision && baseRevision === undefined) {
        logger.warn(`[v4-pane] slash ${command.kind} 缺少 baseRevision`);
        return true;
      }
      const ack = await dispatchCommand(
        type,
        payload,
        targetSessionId,
        withBaseRevision ? baseRevision : undefined,
      );
      if (ack.status === "accepted") onAccepted?.(ack.commandId);
      if (
        ack.reasonCode === "guard.heldQueueConfirmationStale" ||
        // T-853: the projection was behind the host -- it still showed a running
        // queue while the host already held it. Ask the operator, never toast.
        (ack.reasonCode === "heldQueueDispositionRequired" && !heldQueueDisposition)
      ) {
        return "confirmationRequired";
      }
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(
          `[v4-pane] slash ${command.kind} 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`,
        );
        if (command.kind === "compact" && ack.reasonCode === "compactOperationLock") {
          toast(intl.formatMessage({ id: "chat.compact.duplicateBlocked" }));
        } else if (command.kind === "compact" && ack.reasonCode === "activeTurn") {
          // 兼容尚未升级的 CLI：旧端仍会返回 activeTurn，不能再次无声清空命令。
          toast(intl.formatMessage({ id: "chat.compact.runningBlocked" }));
        }
      } else if (command.kind === "compact" && compactExpectedToQueue) {
        toast(intl.formatMessage({ id: "chat.compact.queued" }));
      } else if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(targetSessionId);
      }
      return true;
    },
    [dispatchCommand, intl, settleCurrentQueueInputs],
  );

  // Filled below (the queue handlers come after the send path): "Clear the queue".
  const clearQueueRef = useRef<() => void>(() => undefined);
  const dispatchSendTextAfterConfig = useCallback(
    async (
      text: string,
      options: ConversationComposerSendOptions | undefined,
      createSourceAtSend: SessionCreateSource,
    ) => {
      let onAcceptedSelection: (() => void) | undefined;
      const dispatchSubmissionCommand = async (...args: Parameters<typeof dispatchCommand>) => {
        const ack = await dispatchCommand(...args);
        // 在原 accepted 边界写回推荐选择，早于新 Session 的草稿转移；失败不改用户意图。
        if (ack.status === "accepted" && submissionConfigFromCommand(args[0], args[1]))
          onAcceptedSelection?.();
        return ack;
      };
      // 进入 barrier 前已经冻结；等待配置/附件期间不再回读 Composer 或 Session。
      let submission = options?.submission ?? null;
      const heldQueueDisposition = options?.heldQueueDisposition;
      const expectedHeldQueueItemIds = options?.expectedHeldQueueItemIds;
      const readyAttachments = options?.attachments ?? [];
      const sharedContextRefs = options?.sharedContextRefs;
      const contextAttachmentCount = options?.contextAttachmentCount ?? 0;
      let slashCommand = parseV4VisibleSlashCommand(text, readyAttachments, {
        contextAttachmentCount,
      });

      // `/loop <n> "<text>"`：同一次提交展开为 n 条普通 prompt 走既有准入。
      // 拦截点在 parseV4VisibleSlashCommand 之后、草稿 promotion 与任何
      // command admission 之前——此处是整条提交的唯一收口（草稿/已有会话、
      // 预热/现建会话都汇流于此），展开与否可在此决定，准入语义保持不变。
      // `loopTexts === null` 表示普通提交（非 /loop），下方路径完全不变；
      // 非 null 时 `loopTexts[0]` 是首发（按普通 prompt 的 delivery 启动），
      // 从第二份起强制 queued：准入层对已有 turn 的 sendText 本就排队，
      // 这份显式 requestedDelivery 保证首回合启动后不会被当作 startNow 抢占。
      const loopTexts =
        slashCommand?.kind === "loop"
          ? expandLoopTexts(slashCommand.count, slashCommand.text)
          : slashCommand?.kind === "nightHunt"
            ? zaicodeNightHuntTexts(slashCommand)
            : null;
      if (loopTexts !== null && loopTexts.length === 0) return "blocked" as const;
      const isNightHunt = slashCommand?.kind === "nightHunt";
      // T-828: one night at a time. A second press on a queued night is a slip of the hand.
      if (
        isNightHunt &&
        hasZaicodeNightHunt((snapshotRef.current?.queue.items ?? []).map((item) => item.text))
      ) {
        toast(intl.formatMessage({ id: "chat.nightHunt.alreadyQueued" }), { variant: "warning" });
        return "blocked" as const;
      }
      if (loopTexts !== null) slashCommand = null;

      const isMechanicalContinue = isRecognizedContinueCommand(text, readyAttachments);

      // `/plan` 首版只消费纯文本。必须在 provider readiness 和任何 command admission 之前
      // 拒绝附件/context，否则原始 `/plan ...` 会退化成普通 prompt，既绕过产品边界又清空草稿。
      if (slashCommand?.kind === "unsupportedPlanShortcut") {
        toast(intl.formatMessage({ id: "chat.plan.attachmentsBlocked" }));
        return "blocked" as const;
      }

      // `/loop` 畸形输入：什么都不发，草稿原样保留在 Composer（blocked 路径
      // 不清草稿也不回滚 history），操作者改好后重新提交即可。
      if (slashCommand?.kind === "invalidLoop") {
        const reasonIds: Record<LoopParseErrorReason, string> = {
          missingCount: "chat.loop.missingCount",
          nonNumericCount: "chat.loop.nonNumericCount",
          countOutOfRange: "chat.loop.countOutOfRange",
          missingText: "chat.loop.missingText",
          unterminatedQuote: "chat.loop.unterminatedQuote",
          trailingAfterQuote: "chat.loop.trailingAfterQuote",
        };
        toast(intl.formatMessage({ id: reasonIds[slashCommand.reason] }, { max: LOOP_MAX_COUNT }));
        return "blocked" as const;
      }

      // 空 /plan 与模式菜单相同，只编辑当前 Composer，不提前改写 Agent 执行状态。
      if (slashCommand?.kind === "planShortcut") {
        handleDraftSwitchMode("plan");
        if (submission) submission = { ...submission, planEnabled: true };
        if (!slashCommand.task) return "sent" as const;
      }

      if (!isMechanicalContinue && !(await ensureDraftModelReadyForSend())) {
        return "blocked" as const;
      }

      let effectiveText = text;
      if (loopTexts !== null) {
        // 首发按普通 prompt 发送展开后的第一份；其余份数在首发 accepted
        // 后由 admitLoopRemainder 以 queued delivery 逐份准入（见下方）。
        effectiveText = loopTexts[0]!;
      }
      if (slashCommand?.kind === "planShortcut") {
        // 命令显式指定本次 Submission 的模式，不能靠另一条 CAS 的先后顺序保证。
        effectiveText = slashCommand.task;
        // 命令只负责配置 shortcut；后续必须走普通 sendText，不能进入 goal/compact command 分支。
        slashCommand = null;
      }
      // create/send ACK 期间用户可能切换任务或创建另一份 draft。
      // placement 必须绑定发送开始时的稳定 identity，不能在完成回调里读取当前 workspace 草稿。
      const groupedDraftTaskAtSend =
        sessionId === null
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .groupedDraftTask
          : null;
      const selectionSideSlashCommand =
        sessionId && (appSlashCommands?.length ?? 0) > 0
          ? parseSelectionSideSlashCommand(text, readyAttachments, {
              contextAttachmentCount,
              enabledCommandNames: availableSelectionSideSlashCommandNames,
            })
          : null;
      if (sessionId && selectionSideSlashCommand) {
        const created = await handleOpenSelectionSideConversationWithPrompt(
          selectionSideSlashCommand.text,
          options?.telemetrySeed,
        );
        return created ? ("sent" as const) : ("blocked" as const);
      }
      if (
        submission?.planEnabled &&
        slashCommand !== null &&
        (slashCommand.kind === "sendGoalCommand" ||
          slashCommand.kind === "resumeGoal" ||
          slashCommand.kind === "emptyGoal" ||
          slashCommand.kind === "unsupportedGoal")
      ) {
        // Plan 模式不能创建、更新或恢复 goal。必须在 draft promotion / command dispatch
        // 之前拒绝，否则即使 CLI 后续拒绝，composer 也会误以为发送成功并清空用户输入。
        toast(intl.formatMessage({ id: "chat.goal.planModeBlocked" }));
        return "blocked" as const;
      }
      if (!submission) {
        if (isMechanicalContinue) {
          submission = {
            modelSelection: draftConfigRef.current.modelSelection ?? {
              providerId: "default",
              modelId: "default",
            },
            mode: (draftConfigRef.current.mode as any) ?? "yolo",
            planEnabled: false,
          };
        } else {
          logger.warn("[v4-pane] Submission 缺少完整模型或模式配置");
          return "blocked" as const;
        }
      }
      const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
      if (
        !isMechanicalContinue &&
        currentRoutingMode === "choice" &&
        !heldQueueDisposition &&
        (slashCommand === null || slashCommand.kind === "sendGoalCommand")
      ) {
        // UI choice 只对普通输入和 /goal <新目标> 生效；/compact 直接追加暂停队列，
        // resumeGoal 等控制命令也不应被发送消息确认框截获。
        return "confirmationRequired" as const;
      }
      if (
        !isMechanicalContinue &&
        (slashCommand === null || slashCommand.kind === "sendGoalCommand")
      ) {
        const original = submission.modelSelection;
        const chosen = await recommendStartPlan(original);
        if (!chosen) return "blocked" as const;
        if (chosen !== original) {
          onAcceptedSelection = captureAcceptedModelSelection(chosen, original);
          submission = { ...submission, modelSelection: chosen };
        }
        // T-167: 最后一个路由决定点。派发器每个 job 都问 resolveProviderQuotaRoute，
        // 手发回合也必须问同一个；已被证实欠费到点的 provider 不再被这条消息再撞一次。
        // 改道只发生一次，且必须让操作者看见「切到哪、欠到几点」。
        const routed = routeComposerSelection(
          submission.modelSelection,
          modelSelectionView,
          Date.now(),
          {
            requirements: {
              requiresImage: readyAttachments.some(({ mime }) => mime.startsWith("image/")),
              requiresAudio: readyAttachments.some(({ mime }) => mime.startsWith("audio/")),
              requiresVideo: readyAttachments.some(({ mime }) => mime.startsWith("video/")),
              requiresPdf: readyAttachments.some(({ mime }) => mime === "application/pdf"),
            },
          },
        );
        if (!routed.fallback && routed.holdUntil && isZaicodeProductMode()) {
          toast(intl.formatMessage({ id: "zaicode.settings.fallback.noFree" }));
          return "blocked" as const;
        }
        if (routed.fallback) {
          logger.info("[zaicode] composer send -> fallback route", {
            from: submission.modelSelection,
            to: routed.selection,
            holdUntil: routed.holdUntil,
          });
          onAcceptedSelection = captureAcceptedModelSelection(
            routed.selection,
            submission.modelSelection,
          );
          submission = { ...submission, modelSelection: routed.selection };
          toast(
            intl.formatMessage(
              { id: "zaicode.fallback.routeHold" },
              {
                fromModel: original.modelId,
                toModel: routed.selection.modelId,
                until: routed.holdUntil ?? "",
              },
            ),
          );
        }
      }
      // `/loop` 余量准入：首发 accepted 且目标会话确定后，把第 2..n 份同文本
      // 以 queued delivery 逐份送入同一 sendText 准入（与操作者手敲 n 次
      // 完全相同的 provenance / 队列语义）。失败即停：已准入的份数保留在
      // 队列里按序执行，未准入的不静默重试——操作者可在队列面板看到现状，
      // 首发之外的丢失以 toast 明确告知，不会无声吞掉。
      const admitLoopRemainder = async (targetSessionId: string) => {
        if (loopTexts === null || loopTexts.length <= 1) return;
        let admitted = 0;
        for (const loopText of loopTexts.slice(1)) {
          try {
            const loopAck = await dispatchSubmissionCommand(
              "sendText",
              {
                text: loopText,
                ...submission,
                requestedDelivery: "queue",
                // Held-queue choice is NOT repeated: the first send settled it, and a
                // second clearQueueAndSend could wipe the copies already queued.
              },
              targetSessionId,
              undefined,
              undefined,
              options?.telemetrySeed,
            );
            if (loopAck.status !== "accepted")
              throw new CommandRejectionError(loopAck, "sendText 被拒绝");
            admitted += 1;
          } catch (error) {
            logger.warn("[v4-pane] /loop 余量准入失败，停止展开", {
              admitted: admitted + 1,
              total: loopTexts.length,
              error: error instanceof Error ? error.message : String(error),
            });
            toast(
              intl.formatMessage(
                { id: "chat.loop.partialFailure" },
                { admitted: admitted + 1, total: loopTexts.length },
              ),
              { variant: "warning" },
            );
            return;
          }
        }
        // Copies admitted behind a held queue would wait for a press nobody makes: whoever
        // asked for N turns asked for the queue to run.
        const held = snapshotRef.current;
        if (held?.sessionId === targetSessionId && !held.queue.autoDrain) {
          await executeZaicodeQueueManualResume({
            sessionId: targetSessionId,
            revision: held.revision,
            dispatchCommand: (type, payload, resumeSessionId, revision) =>
              dispatchCommand(type, payload, resumeSessionId, revision),
          });
        }
        if (isNightHunt) {
          toast(intl.formatMessage({ id: "chat.nightHunt.queued" }, { count: loopTexts.length }), {
            durationMs: 12_000,
            dismissible: true,
            actionLabel: intl.formatMessage({ id: "chat.queue.sendConfirm.clear" }),
            onAction: () => clearQueueRef.current(),
          });
        }
      };
      const prewarmTargetBeforeSend =
        sessionId === null ? prewarmBindingRef.current?.sessionId : null;
      if (prewarmTargetBeforeSend) {
        // 屏障只保证已经入队的命令完成；若点击配置时预热 session/snapshot 尚未
        // 就绪，命令可能当时没有目标。首发绑定确定的预热 session 前再同步一次
        // 草稿权威配置，禁止 UI 新值与 runtime 旧值分叉。
        await ensureDraftPrewarmConfigBeforeSendRef.current(prewarmTargetBeforeSend);
      }
      // slash 命令优先：已有 session 直接消费；draft 首发 /goal 先建空会话再发命令。
      // 携带附件或网页元素上下文时不消费为 v4 原生命令（compact/goal 等无附件语义），随 sendText 直发。
      if (sessionId && slashCommand) {
        const consumed = await dispatchSlashCommand(
          slashCommand,
          sessionId,
          snapshotRef.current?.revision,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
        );
        if (consumed === "confirmationRequired") return consumed;
        if (consumed) {
          onAcceptedSelection?.();
          return;
        }
      }
      const draftSlashCommand =
        slashCommand?.kind === "sendGoalCommand" ||
        slashCommand?.kind === "resumeGoal" ||
        slashCommand?.kind === "emptyGoal" ||
        slashCommand?.kind === "unsupportedGoal"
          ? slashCommand
          : null;
      if (!sessionId && draftSlashCommand) {
        if (
          draftSlashCommand.kind === "emptyGoal" ||
          draftSlashCommand.kind === "unsupportedGoal"
        ) {
          await dispatchSlashCommand(
            draftSlashCommand,
            prewarmBindingRef.current?.sessionId ?? "__draft__",
            undefined,
            heldQueueDisposition,
            expectedHeldQueueItemIds,
            submission,
          );
          return;
        }
        const prewarm = prewarmBindingRef.current;
        if (prewarm?.beginPromotion()) {
          try {
            const consumed = await dispatchSlashCommand(
              draftSlashCommand,
              prewarm.sessionId,
              0,
              heldQueueDisposition,
              expectedHeldQueueItemIds,
              submission,
              (messageId) => reportDraftCreated(prewarm.sessionId, createSourceAtSend, messageId),
            );
            if (consumed === "confirmationRequired") return consumed;
            if (consumed) {
              onAcceptedSelection?.();
              prewarm.promote();
              handleDraftSessionCreated(
                prewarm.sessionId,
                groupedDraftTaskAtSend,
                createSourceAtSend,
              );
              return;
            }
          } catch (error) {
            if (isProviderNotReadyError(error)) throw error;
            // 与普通首发相同：slash command 写出后的 transport error 也是 admission
            // 结果未知，不能 discard 后换 session/command 再执行一次。
            logger.warn(
              `[v4-draft-prewarm] 预热会话 slash 结果未知，保留原 command 禁止自动重发: ${String(error)}`,
            );
            throw error;
          }
        }
        const draftConfigPayload = buildDraftCreateConfigPayload(
          { ...draftConfigRef.current, modelSelection: submission.modelSelection },
          appFollowupMode,
        );
        const recoveryParentSessionId = draftRecoveryParentSessionId();
        const createAck = await dispatchSubmissionCommand(
          "createSession",
          {
            workspaceId: workspaceKey,
            ...(recoveryParentSessionId
              ? { parentSessionId: recoveryParentSessionId, recoveryReplacement: true }
              : {}),
            ...draftConfigPayload,
          },
          null,
        );
        if (createAck.status !== "accepted") {
          throw new CommandRejectionError(createAck, "createSession 被拒绝");
        }
        const createResult = createAck.result;
        if (!createResult || createResult.type !== "createSession") {
          throw new Error("createSession 缺少 sessionId");
        }
        const newSessionId = createResult.sessionId;
        handleDraftSessionCreated(newSessionId, groupedDraftTaskAtSend, createSourceAtSend);
        await dispatchSlashCommand(
          draftSlashCommand,
          newSessionId,
          0,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
          (messageId) => reportDraftCreated(newSessionId, createSourceAtSend, messageId),
        );
        return;
      }
      if (!sessionId) {
        // 草稿附件在 composer 中已绑定预热 session 完成预传。
        // 这里只提交 ready ref，禁止在 send click 内再启动上传。
        const prewarm = prewarmBindingRef.current;
        if (prewarm?.beginPromotion()) {
          try {
            const ack = await dispatchSubmissionCommand(
              "sendText",
              {
                text: effectiveText,
                ...submission,
                ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
                ...(sharedContextRefs?.length ? { context_refs: sharedContextRefs } : {}),
              },
              prewarm.sessionId,
              undefined,
              undefined,
              options?.telemetrySeed,
            );
            if (ack.status === "accepted") {
              prewarm.promote();
              handleDraftSessionCreated(
                prewarm.sessionId,
                groupedDraftTaskAtSend,
                createSourceAtSend,
                ack.commandId,
              );
              await admitLoopRemainder(prewarm.sessionId);
              return;
            }
            // failed ACK 也可能发生在 runtime 已启动、但 TurnStarted projection commit
            // 超时之后；模型工具副作用无法靠 failed ACK 回滚，不能自动换 command 重跑。
            logger.warn(
              `[v4-draft-prewarm] 预热会话首发未 accepted（${ack.reasonCode ?? ack.status}），禁止自动重发`,
            );
            throw new CommandRejectionError(ack, "预热会话首发未 accepted");
          } catch (error) {
            if (isProviderNotReadyError(error)) throw error;
            if (readyAttachments.length > 0) throw error;
            // Bug 原因：transport error 不能证明 Agent 没有 admission；failed ACK 也可能
            // 晚于 runtime 启动和工具副作用。旧逻辑统一 discard 预热会话并自动
            // createSession(firstInput)，会把同一次提交跑两遍。保留 pending 生命周期和
            // command 对账线索，异常交给 composer 保留草稿，禁止自动换 command 重发。
            logger.warn(
              `[v4-draft-prewarm] 预热会话首发未确认成功，保留原 command 禁止自动重发: ${String(error)}`,
            );
            throw error;
          }
        }
        // fallback：无预热（创建失败/已丢弃）时现场建会话。草稿已选 config 随
        // createSession 携带（CLI 归并请求与 runtime 缺省，首发即用草稿选择）。
        // fallback 有 prewarm 投影时必须以 Agent 当前配置为 base；只有从未拿到投影
        // 才使用冻结的初始化元组。否则 provider fallback 后会把 localStorage 旧模型重新写回。
        const draftConfigPayload = buildDraftCreateConfigPayload(
          { ...draftConfigRef.current, modelSelection: submission.modelSelection },
          appFollowupMode,
        );
        const recoveryParentSessionId = draftRecoveryParentSessionId();
        if (readyAttachments.length === 0 && !sharedContextRefs?.length) {
          const ack = await dispatchSubmissionCommand(
            "createSession",
            {
              workspaceId: workspaceKey,
              ...(recoveryParentSessionId
                ? { parentSessionId: recoveryParentSessionId, recoveryReplacement: true }
                : {}),
              firstInput: { text: effectiveText, ...submission },
              ...draftConfigPayload,
            },
            null,
            undefined,
            undefined,
            options?.telemetrySeed,
            undefined,
            createSourceAtSend,
          );
          if (ack.status !== "accepted") {
            throw new Error(ack.reasonCode ?? "createSession 被拒绝");
          }
          const result = ack.result;
          if (!result || result.type !== "createSession") {
            throw new Error("createSession 缺少 sessionId");
          }
          handleDraftSessionCreated(
            result.sessionId,
            groupedDraftTaskAtSend,
            createSourceAtSend,
            ack.commandId,
          );
          await admitLoopRemainder(result.sessionId);
          return;
        }
        // 本地 desktop localPath 是零拷贝 ready，不依赖 attachment transaction；极短窗口内
        // 预热 session 可能还未返回。此时仍可先创建空 session，再提交现成 ref，发送点击内
        // 不做任何附件上传，也不会让非 ready 附件绕过 composer 门禁。
        const createAck = await dispatchSubmissionCommand(
          "createSession",
          {
            workspaceId: workspaceKey,
            ...(recoveryParentSessionId
              ? { parentSessionId: recoveryParentSessionId, recoveryReplacement: true }
              : {}),
            ...draftConfigPayload,
          },
          null,
        );
        if (createAck.status !== "accepted") {
          throw new CommandRejectionError(createAck, "createSession 被拒绝");
        }
        const createResult = createAck.result;
        if (!createResult || createResult.type !== "createSession") {
          throw new Error("createSession 缺少 sessionId");
        }
        const newSessionId = createResult.sessionId;
        const sendAck = await dispatchSubmissionCommand(
          "sendText",
          {
            text: effectiveText,
            attachments: readyAttachments,
            ...submission,
            ...(sharedContextRefs?.length ? { context_refs: sharedContextRefs } : {}),
          },
          newSessionId,
          undefined,
          undefined,
          options?.telemetrySeed,
        );
        if (sendAck.status !== "accepted") {
          throw new CommandRejectionError(sendAck, "sendText 被拒绝");
        }
        handleDraftSessionCreated(
          newSessionId,
          groupedDraftTaskAtSend,
          createSourceAtSend,
          sendAck.commandId,
        );
        await admitLoopRemainder(newSessionId);
        return;
      }
      // 附件 ref 已在 composer 预传状态机中收口。
      const ack = await dispatchSubmissionCommand(
        "sendText",
        {
          text: effectiveText,
          ...submission,
          ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
          ...(options?.requestedDelivery
            ? {
                // 立即发送曾先投影 QueueItem，再等待二次
                // sendQueuedNow，导致队列中间态外泄且输入框延迟清空。现在由
                // CLI 原子 stop + start，accepted ACK 即是 Composer 清空边界。
                requestedDelivery: options.requestedDelivery,
              }
            : {}),
          ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
          ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          ...(sharedContextRefs?.length ? { context_refs: sharedContextRefs } : {}),
        },
        sessionId,
        undefined,
        undefined,
        options?.telemetrySeed,
      );
      if (
        ack.reasonCode === "guard.heldQueueConfirmationStale" ||
        // T-853: the snapshot said the queue was running (no choice asked), the
        // host had already held it. That is the confirmation case, not an error.
        (ack.reasonCode === "heldQueueDispositionRequired" && !heldQueueDisposition)
      ) {
        return "confirmationRequired" as const;
      }
      if (ack.status !== "accepted") {
        throw new CommandRejectionError(ack, "sendText 被拒绝");
      }
      if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(sessionId);
      }
      if (sessionId) await admitLoopRemainder(sessionId);
    },
    [
      dispatchCommand,
      recommendStartPlan,
      captureAcceptedModelSelection,
      dispatchSlashCommand,
      ensureDraftModelReadyForSend,
      availableSelectionSideSlashCommandNames,
      appSlashCommands,
      appFollowupMode,
      handleDraftSessionCreated,
      reportDraftCreated,
      handleDraftSwitchMode,
      handleOpenSelectionSideConversationWithPrompt,
      intl,
      lease,
      modelSelectionView,
      resolveInitialDraftConfig,
      createSubmissionFromComposer,
      sessionId,
      settleCurrentQueueInputs,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const dispatchSendText = useCallback(
    (text: string, options?: ConversationComposerSendOptions) => {
      const createSource = useZCodeSessionStore
        .getState()
        .getWorkspaceState(workspacePath, workspaceIdentity).draftCreateSource;
      const submissionOptions = {
        ...options,
        submission:
          options?.submission === undefined ? createSubmissionFromComposer() : options.submission,
      };
      // followupMode 仍通过 Session CAS 同步；模型和模式已封装进 Submission，不再
      // 依赖“配置命令先到、sendText 后到”的跨命令时序。
      return configCommandBarrier.enqueue(async () => {
        try {
          return await dispatchSendTextAfterConfig(text, submissionOptions, createSource);
        } catch (error) {
          if (sessionId === null && isProviderNotReadyError(error)) {
            // UI 预检查与 Host getClient 之间 registry 仍可能失效。竞态命中时收敛成
            // 同一个正常等待态，不走异常发送路径，也不清空 composer。
            markDraftProviderNotReady();
            return "blocked" as const;
          }
          throw error;
        }
      });
    },
    [
      configCommandBarrier,
      createSubmissionFromComposer,
      dispatchSendTextAfterConfig,
      markDraftProviderNotReady,
      sessionId,
      workspacePath,
      workspaceIdentity,
    ],
  );

  const focusTimelineToLatest = useCallback(() => {
    timelineScrollToBottomRef.current?.();
  }, []);

  const handleSendText = useCallback(
    async (
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      // 发送前冻结本次 admission 预期：command ACK 回来时 projection 可能已经切到 running，
      // 不能用更新后的 enqueue mode 反推刚提交的 prompt 是否原本立即发送。
      const shouldFocusLatest = shouldFocusTimelineAfterComposerSend({
        draftMode: sessionId === null,
        inputRoutingMode: snapshotRef.current?.inputRouting.mode ?? null,
        heldQueueDisposition: options?.heldQueueDisposition,
      });
      try {
        const sendResult = await dispatchSendText(text, options);
        if (sendResult === "blocked" || sendResult === "confirmationRequired") {
          return sendResult;
        }
        setSendSubmissionError(null);
        if (shouldFocusLatest) {
          focusTimelineToLatest();
        }
        return "sent";
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const runtimeModelUnavailable = detail.includes("provider.notInRegistry");
        const rejectionReasonCode =
          error instanceof CommandRejectionError
            ? error.reasonCode
            : error &&
                typeof error === "object" &&
                "reasonCode" in error &&
                typeof (error as any).reasonCode === "string"
              ? (error as any).reasonCode
              : undefined;

        const code =
          rejectionReasonCode ??
          (runtimeModelUnavailable ? "ZCODE_RUNTIME_MODEL_UNAVAILABLE" : "SEND_FAILED");

        // When an authoritative rejection code or message is available, show that actionable
        // message instead of masking it behind generic chat.error.sendFailed.
        const message =
          rejectionReasonCode && error instanceof Error && error.message
            ? error.message
            : runtimeModelUnavailable
              ? detail
              : intl.formatMessage({ id: "chat.error.sendFailed" });

        // 首发前 switchModelConfig 失败只会抛回 Composer；Composer 为了保留草稿
        // 仅写日志，不会生成 snapshot.control.lastError，用户看到的结果就是“点击没反应”。
        // 这里把 admission 前失败收口为 pane-local 错误横幅，不改变 desktop continuous 或
        // Web remote replayable 的发送/恢复语义，草稿仍由 Composer 原路径保留。
        setSendSubmissionError({
          code,
          message,
          detail: detail !== message ? detail : undefined,
          ...(sessionId ? { taskId: sessionId } : {}),
        });
        throw error;
      }
    },
    [dispatchSendText, focusTimelineToLatest, intl, sessionId],
  );

  const handleComposerDraftStateChange = useCallback(
    (state: { hasContent: boolean; busy: boolean }) => {
      composerDraftStateRef.current = state;
    },
    [],
  );
  const handleFork = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // forkAssistant 是 CAS 命令：baseRevision 取当前投影 revision。
      void dispatchCommand(
        "forkAssistant",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "duplicate") {
          logger.warn(`[v4-pane] fork 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          return;
        }
        if (ack.result?.type === "forkAssistant") {
          // 原地切到 child session（与新建会话同一选择路径）。
          onSessionCreated?.(ack.result.sessionId);
        }
      });
    },
    [dispatchCommand, onSessionCreated, sessionId],
  );

  // ZAICODE：编辑重发 / 重试沿用 Session 已持久化的模型。撞 GLM 额度后用户在 Composer
  // 换成 SAIFREN，再撤销并重发时仍会打到 GLM（回归）。重放前先把 Session 模型对齐到
  // Composer 当前选择；该函数在 dispatchConfigCas 定义后赋值。
  const zaicodeAlignSessionModelRef = useRef<() => Promise<void>>(async () => {});
  const handleEdit = useCallback(
    async (
      target: ConversationRowTarget,
      newText: string,
      attachments?: readonly AttachmentRef[],
      workspaceMode: "preserve" | "rewind" = "preserve",
    ) => {
      if (!sessionId || snapshotRef.current === null) return false;
      if (!newText.trim() && (!attachments || attachments.length === 0)) {
        logger.warn("[v4-pane] edit 跳过：行内编辑内容为空且无附件");
        return false;
      }
      await zaicodeAlignSessionModelRef.current();
      const current = snapshotRef.current;
      if (current === null) return false;
      const editPayload = {
        target,
        newText,
        workspaceMode,
        // editUserQuery 的 attachments 缺省表示保留 canonical 原附件；
        // 只有显式透传 []，CLI 才能区分“用户删除全部”与“调用方未修改附件”。
        ...(attachments ? { attachments: [...attachments] } : {}),
      };
      let ack = await dispatchCommand(
        "editUserQuery",
        editPayload,
        sessionId,
        current.revision,
        current.logEpoch,
      );
      if (ack.status === "stale" && isZaicodeProductMode()) {
        // 模型对齐会推进 revision；投影尚未追上时按决策 revision 重放一次。
        ack = await dispatchCommand(
          "editUserQuery",
          editPayload,
          sessionId,
          ack.revisionAtDecision,
          current.logEpoch,
        );
      }
      if (ack.status !== "accepted" && ack.status !== "duplicate") {
        logger.warn(`[v4-pane] edit 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        return false;
      }
      // fork ACK 只做旧协议解码兼容；新 edit 永不导航 child。blocked 由行内冲突弹窗处理。
      return ack;
    },
    [dispatchCommand, sessionId],
  );

  const dispatchRetryTurn = useCallback(
    async (target: ConversationRowTarget): Promise<CommandAck> => {
      if (!sessionId || snapshotRef.current === null) {
        throw new Error("retryTurn 缺少当前 session 投影");
      }
      await zaicodeAlignSessionModelRef.current();
      const current = snapshotRef.current;
      if (current === null) throw new Error("retryTurn 缺少当前 session 投影");
      // retryTurn 是 CAS 命令：baseRevision 取当前投影 revision。
      const ack = await dispatchCommand(
        "retryTurn",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
      if (ack.status === "stale" && isZaicodeProductMode()) {
        return dispatchCommand(
          "retryTurn",
          { target },
          sessionId,
          ack.revisionAtDecision,
          current.logEpoch,
        );
      }
      return ack;
    },
    [dispatchCommand, sessionId],
  );

  const handleRetry = useCallback(
    (target: ConversationRowTarget) => {
      void dispatchRetryTurn(target)
        .then((ack) => {
          if (ack.status !== "accepted") {
            logger.warn(`[v4-pane] retry 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch((error: unknown) => {
          logger.warn("[v4-pane] retry 提交失败", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [dispatchRetryTurn],
  );

  // T-750: expected queue lifecycle races are silent. A compact inline notice is
  // the most the operator sees; the technical disposition goes to the log.
  const [queueLifecycleNotice, setQueueLifecycleNotice] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const queueLifecycleNoticeTimerRef = useRef<number | null>(null);
  const lastQueueLifecycleNoticeRef = useRef<{ key: string; at: number } | null>(null);
  const showQueueLifecycleNotice = useCallback(
    (notice: { key: string; message: string } | null) => {
      if (!notice) return;
      const now = Date.now();
      const last = lastQueueLifecycleNoticeRef.current;
      if (last && last.key === notice.key && now - last.at < 10_000) return;
      lastQueueLifecycleNoticeRef.current = { key: notice.key, at: now };
      setQueueLifecycleNotice(notice);
      if (queueLifecycleNoticeTimerRef.current !== null) {
        window.clearTimeout(queueLifecycleNoticeTimerRef.current);
      }
      queueLifecycleNoticeTimerRef.current = window.setTimeout(() => {
        queueLifecycleNoticeTimerRef.current = null;
        setQueueLifecycleNotice(null);
      }, 6_000);
    },
    [],
  );
  useEffect(
    () => () => {
      if (queueLifecycleNoticeTimerRef.current !== null) {
        window.clearTimeout(queueLifecycleNoticeTimerRef.current);
        queueLifecycleNoticeTimerRef.current = null;
      }
    },
    [],
  );

  const clearQueueControlsFor = useCallback((queueItemId: string) => {
    setQueueEditTarget((target) => (target?.queueItemId === queueItemId ? null : target));
    setPendingQueueEdit((pending) => (pending?.queueItemId === queueItemId ? null : pending));
  }, []);

  // A stale projection after a terminal disposition: re-hydrate ONCE, bounded,
  // and only when the obsolete row is still visible. Never loop.
  const reconcileRetriedQueueItemsRef = useRef<Set<string>>(new Set());
  const reconcileQueueProjection = useCallback(
    (queueItemId: string) => {
      if (!sessionId || reconcileRetriedQueueItemsRef.current.has(queueItemId)) return;
      reconcileRetriedQueueItemsRef.current.add(queueItemId);
      window.setTimeout(() => {
        const current = snapshotRef.current;
        if (!current || current.sessionId !== sessionId) return;
        if (!current.queue.items.some((item) => item.queueItemId === queueItemId)) return;
        logger.info("[v4-pane] stale queue row survived a terminal disposition; rehydrating once", {
          sessionId,
          queueItemId,
        });
        void lease?.store.retry();
      }, 1_200);
    },
    [lease, sessionId],
  );

  const settleQueueLifecycleRace = useCallback(
    (
      action: "edit" | "guide" | "sendNow",
      queueItemId: string,
      ack: { status: string; reasonCode?: string | null },
      sourceCommandId?: string,
    ): boolean => {
      const disposition = classifyQueueLifecycleRaceAck(ack);
      if (disposition === null) return false;
      logger.info("[v4-pane] queue action settled by lifecycle disposition", {
        sessionId,
        action,
        queueItemId,
        disposition,
        status: ack.status,
        reasonCode: ack.reasonCode ?? null,
      });
      if (sessionId && sourceCommandId) pendingCommandRegistry.settle(sessionId, sourceCommandId);
      clearQueueControlsFor(queueItemId);
      showQueueLifecycleNotice(queueCancelInlineNotice(disposition));
      if (queueCancelNeedsReconcile(disposition)) reconcileQueueProjection(queueItemId);
      return true;
    },
    [clearQueueControlsFor, reconcileQueueProjection, sessionId, showQueueLifecycleNotice],
  );

  const pendingDeleteQueueItemIdsRef = useRef<Set<string>>(new Set());

  const cancelQueueItem = useCallback(
    async (queueItemId: string): Promise<ZaicodeQueueCancelResult> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return "gone";
      // Rapid repeated clicks must not mint concurrent cancel commands.
      if (pendingDeleteQueueItemIdsRef.current.has(queueItemId)) return "gone";
      pendingDeleteQueueItemIdsRef.current.add(queueItemId);
      const existingItem = current.queue.items.find((item) => item.queueItemId === queueItemId);
      const sourceCommandId = existingItem?.sourceCommandId;
      try {
        let ack = await dispatchCommand(
          "deleteQueueItem",
          { queueItemId },
          sessionId,
          current.revision,
        );
        // Bounded: a turn that streams moves the revision again while the retry travels.
        for (
          let retry = 0;
          retry < 3 &&
          ack.status === "stale" &&
          ack.revisionAtDecision !== undefined &&
          !staleAckIsAuthorityBlocked(ack);
          retry += 1
        ) {
          ack = await dispatchCommand(
            "deleteQueueItem",
            { queueItemId },
            sessionId,
            ack.revisionAtDecision,
          );
        }
        const disposition = classifyQueueCancelAck(ack);
        if (disposition === "cancelled" || disposition === "already-cancelled") {
          // Idempotent cancellation: the second cancel is a silent success.
          // If an already-cancelled ghost row is still visible, reconcile once.
          if (sourceCommandId) pendingCommandRegistry.settle(sessionId, sourceCommandId);
          clearQueueControlsFor(queueItemId);
          if (disposition === "already-cancelled") reconcileQueueProjection(queueItemId);
          return disposition === "cancelled" ? "cancelled" : "gone";
        }
        if (queueCancelNeedsReport(disposition)) {
          logger.warn("[v4-pane] deleteQueueItem refused by a boundary", {
            sessionId,
            queueItemId,
            status: ack.status,
            reasonCode: ack.reasonCode ?? null,
            disposition,
          });
          const outcome = classifyQueueActionAck(ack);
          if (queueActionNeedsReport(outcome)) {
            toast(
              intl.formatMessage(
                { id: "chat.queue.actionBlocked" },
                {
                  action: intl.formatMessage({ id: "chat.queue.remove" }),
                  reason: describeQueueRefusal(outcome),
                },
              ),
            );
          }
          return "refused";
        }
        // consumed / dispatching / discarded / failed / unknown: expected
        // lifecycle races, never a popup and never a false "consumed" claim.
        logger.info("[v4-pane] queue cancel settled by lifecycle disposition", {
          sessionId,
          queueItemId,
          disposition,
          status: ack.status,
          reasonCode: ack.reasonCode ?? null,
        });
        if (sourceCommandId) pendingCommandRegistry.settle(sessionId, sourceCommandId);
        clearQueueControlsFor(queueItemId);
        showQueueLifecycleNotice(queueCancelInlineNotice(disposition));
        if (queueCancelNeedsReconcile(disposition)) reconcileQueueProjection(queueItemId);
        return "gone";
      } catch (error) {
        // T-757: a failed durable cancellation settles as a fault, not as a
        // silent no-op. Without this the trash button looked dead: the Host
        // threw (e.g. queue.repository.fenceUnavailable) and nothing was said.
        logger.warn("[v4-pane] deleteQueueItem failed without a disposition", {
          sessionId,
          queueItemId,
          error: error instanceof Error ? error.message : String(error),
        });
        const reason = error instanceof Error && error.message ? error.message : String(error);
        toast(
          intl.formatMessage(
            {
              id: "chat.queue.removeFailed",
              defaultMessage: "Could not remove the queued message: {reason}",
            },
            { reason },
          ),
        );
        return "refused";
      } finally {
        pendingDeleteQueueItemIdsRef.current.delete(queueItemId);
      }
    },
    [
      clearQueueControlsFor,
      dispatchCommand,
      intl,
      reconcileQueueProjection,
      sessionId,
      showQueueLifecycleNotice,
      toast,
    ],
  );

  const handleDeleteQueueItem = useCallback(
    (queueItemId: string) => void cancelQueueItem(queueItemId),
    [cancelQueueItem],
  );
  const handleClearQueue = useZaicodeClearQueue({
    sessionId,
    workspaceKey,
    readQueue: () => snapshotRef.current?.queue ?? null,
    cancelItem: cancelQueueItem,
  });
  clearQueueRef.current = handleClearQueue;

  // T-394：队列行内编辑。只改这一条队列消息的文本，composer 完全不动。
  // ACK 只是受理：stale 用新鲜 revision 重发一次；拒绝/noop 一律不报成功。
  const reportQueueEditRefusal = useCallback(
    (reason: string) => {
      logger.warn(`[v4-pane] queue edit refused: ${reason}`);
      toast(
        intl.formatMessage(
          { id: "chat.queue.actionBlocked" },
          {
            action: intl.formatMessage({ id: "chat.queue.edit" }),
            reason,
          },
        ),
      );
    },
    [intl, toast],
  );

  const handleOpenQueueEdit = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      const existingItem = current.queue.items.find((item) => item.queueItemId === queueItemId);
      if (!existingItem) {
        clearQueueControlsFor(queueItemId);
        reconcileQueueProjection(queueItemId);
        return;
      }
      if (!resolveEditableQueueItem(current.queue.items, queueItemId)) {
        if (
          existingItem.dispatch.state === "reserved" ||
          existingItem.dispatch.state === "promoting"
        ) {
          showQueueLifecycleNotice(queueCancelInlineNotice("dispatching"));
          return;
        }
        reportQueueEditRefusal("guard.queueItemNotEditable");
        return;
      }
      setQueueEditTarget({ sessionId, queueItemId });
    },
    [
      clearQueueControlsFor,
      reconcileQueueProjection,
      reportQueueEditRefusal,
      sessionId,
      showQueueLifecycleNotice,
    ],
  );

  const handleCancelQueueEdit = useCallback(() => {
    setQueueEditTarget(null);
  }, []);

  const handleSaveQueueEdit = useCallback(
    async (queueItemId: string, newText: string): Promise<void> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      const existingItem = current.queue.items.find((item) => item.queueItemId === queueItemId);
      if (!existingItem) {
        clearQueueControlsFor(queueItemId);
        reconcileQueueProjection(queueItemId);
        return;
      }
      if (!resolveEditableQueueItem(current.queue.items, queueItemId)) {
        if (
          existingItem.dispatch.state === "reserved" ||
          existingItem.dispatch.state === "promoting"
        ) {
          clearQueueControlsFor(queueItemId);
          showQueueLifecycleNotice(queueCancelInlineNotice("dispatching"));
          return;
        }
        reportQueueEditRefusal("guard.queueItemNotEditable");
        return;
      }
      const sourceCommandId = existingItem.sourceCommandId;
      try {
        let ack = await dispatchCommand(
          "editQueueItem",
          { queueItemId, newText },
          sessionId,
          current.revision,
        );
        if (queueEditOutcome(ack) === "stale") {
          const fresh = snapshotRef.current;
          if (!fresh || !resolveEditableQueueItem(fresh.queue.items, queueItemId)) {
            // T-750: the item settled between the click and the fresh read. That
            // is a lifecycle race, not an operator error: clear the obsolete
            // editor and let the authoritative projection catch up silently.
            logger.info("[v4-pane] queue edit target vanished during stale retry", {
              sessionId,
              queueItemId,
            });
            clearQueueControlsFor(queueItemId);
            reconcileQueueProjection(queueItemId);
            return;
          }
          ack = await dispatchCommand(
            "editQueueItem",
            { queueItemId, newText },
            sessionId,
            fresh.revision,
          );
        }
        if (queueEditOutcome(ack) !== "saved") {
          if (settleQueueLifecycleRace("edit", queueItemId, ack, sourceCommandId)) {
            return;
          }
          if (isQueueItemGoneAck(ack)) {
            // Stale/consumed/cancelled target: silent settlement + rehydrate.
            logger.info("[v4-pane] queue edit settled by lifecycle disposition", {
              sessionId,
              queueItemId,
              status: ack.status,
              reasonCode: ack.reasonCode ?? null,
            });
            clearQueueControlsFor(queueItemId);
            reconcileQueueProjection(queueItemId);
            return;
          }
          // 拒绝或未命中的项不是"已编辑"：编辑器保持打开，原消息仍是唯一副本。
          reportQueueEditRefusal(ack.reasonCode ?? ack.status);
          return;
        }
      } catch (error) {
        logger.warn("[v4-pane] queue editQueueItem failed", error);
        reportQueueEditRefusal("proto.commandFailed");
        return;
      }
      setPendingQueueEdit({ sessionId, queueItemId, newText });
    },
    [
      clearQueueControlsFor,
      dispatchCommand,
      reconcileQueueProjection,
      reportQueueEditRefusal,
      sessionId,
      settleQueueLifecycleRace,
      showQueueLifecycleNotice,
    ],
  );

  // ArrowUp on an empty composer (T-851) takes the newest queued message out of
  // the queue and puts its text, attachments and settings back into the composer
  // to be corrected and sent again. The queue row's pencil still edits in place
  // (T-394). The composer is only written after the queue confirmed the removal;
  // a message the queue already started is never duplicated. Returning false
  // lets the editor fall back to prompt-history navigation.
  const [composerRestoreRequest, setComposerRestoreRequest] = useState<ComposerRestoreRequest | null>(null);
  const nextComposerRestoreIdRef = useRef(1);
  const [queueRecall, setQueueRecall] = useState<{ sessionId: string; workspaceKey: string } | null>(null);
  const queueRecallRef = useRef(queueRecall);
  queueRecallRef.current = queueRecall;
  const handleComposerRestoreApplied = useCallback((requestId: number) => {
    setComposerRestoreRequest((current) => (current?.requestId === requestId ? null : current));
  }, []);
  const recallQueuedItemToComposer = useCallback(
    async (item: EditableQueueItem): Promise<void> => {
      if (!sessionId || queueRecallRef.current) return;
      const content = queuedItemComposerContent(item, { stripAutoGoal: isZaicodeProductMode() });
      if (!content) return;
      const operation = { sessionId, workspaceKey };
      queueRecallRef.current = operation;
      setQueueRecall(operation);
      try {
        // cancelQueueItem reports refusals and lifecycle races (already sent) itself.
        if ((await cancelQueueItem(item.queueItemId)) !== "cancelled") return;
        const binding = composerBindingRef.current;
        if (binding.sessionId !== sessionId || binding.workspaceKey !== workspaceKey) {
          logger.warn("[v4-pane] queue recall not restored: the composer moved to another task", {
            queueItemId: item.queueItemId,
          });
          return;
        }
        setComposerRestoreRequest({
          requestId: nextComposerRestoreIdRef.current++,
          sessionId,
          workspaceKey,
          ...content,
        });
      } finally {
        queueRecallRef.current = null;
        setQueueRecall(null);
      }
    },
    [cancelQueueItem, sessionId, workspaceKey],
  );
  const handleEmptyComposerArrowUp = useCallback((): boolean => {
    const current = snapshotRef.current;
    if (!sessionId || current === null) return false;
    if (composerDraftStateRef.current.hasContent || composerDraftStateRef.current.busy) {
      return false;
    }
    const candidate = selectNewestEditableQueuedItem(current.queue);
    if (candidate) {
      void recallQueuedItemToComposer(candidate);
      return true;
    }
    // T-865: nothing queued: the last sent message comes back with its attachments. A text-only
    // message stays with the text history (its up/down browsing is unchanged).
    const sent = lastSentUserInputComposerContent(current.rows.window, {
      stripAutoGoal: isZaicodeProductMode(),
    });
    if (!sent || sent.attachments.length === 0) return false;
    setComposerRestoreRequest({
      requestId: nextComposerRestoreIdRef.current++,
      sessionId,
      workspaceKey,
      ...sent,
    });
    return true;
  }, [recallQueuedItemToComposer, sessionId, workspaceKey]);
  const queueRecallActiveForCurrentComposer =
    queueRecall?.sessionId === sessionId && queueRecall.workspaceKey === workspaceKey;

  // 保存完成的判据是权威投影，不是 ACK：投影里看到新文本才关编辑器。
  // 若该项在投影核对窗口内已终态退出队列（消费/取消），静默清掉过期编辑态，
  // 不等超时去弹 proto.projectionNotUpdated。
  useEffect(() => {
    if (!pendingQueueEdit) return;
    const current = snapshotRef.current;
    if (!current) return;
    const stillQueued = current.queue.items.some(
      (item) => item.queueItemId === pendingQueueEdit.queueItemId,
    );
    if (!stillQueued) {
      clearQueueControlsFor(pendingQueueEdit.queueItemId);
      return;
    }
    if (
      !queueEditAppliedInProjection(
        current.queue.items,
        pendingQueueEdit.queueItemId,
        pendingQueueEdit.newText,
      )
    ) {
      return;
    }
    setPendingQueueEdit(null);
    setQueueEditTarget((target) =>
      target?.queueItemId === pendingQueueEdit.queueItemId ? null : target,
    );
  }, [clearQueueControlsFor, pendingQueueEdit, snapshot?.revision]);

  // Host 收下了但投影一直没变：不能无限显示 saving，也不能假装保存成功。
  useEffect(() => {
    if (!pendingQueueEdit) return;
    const timer = setTimeout(() => {
      setPendingQueueEdit(null);
      reportQueueEditRefusal("proto.projectionNotUpdated");
    }, QUEUE_EDIT_VERIFY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pendingQueueEdit, reportQueueEditRefusal]);

  // 切会话时丢弃未完成的编辑目标与生命周期提示，别把旧 session 状态带到新会话。
  useEffect(() => {
    setQueueEditTarget(null);
    setPendingQueueEdit(null);
    setQueueLifecycleNotice(null);
    lastQueueLifecycleNoticeRef.current = null;
    reconcileRetriedQueueItemsRef.current.clear();
    if (queueLifecycleNoticeTimerRef.current !== null) {
      window.clearTimeout(queueLifecycleNoticeTimerRef.current);
      queueLifecycleNoticeTimerRef.current = null;
    }
  }, [sessionId]);

  // T-301: a refused Queue action used to die in logger.warn — the button looked
  // successful and the queued item never moved. Every refusal now names its guard
  // (the SAIPEN authority gate included) exactly once, and a repeated click cannot
  // mint a second dispatch while the first ACK is still out.
  const reportQueueActionRefusal = useCallback(
    (
      actionLabel: string,
      ack: {
        status: string;
        reasonCode?: string | null;
        message?: string | null;
        revisionAtDecision?: number;
      },
    ) => {
      const outcome = classifyQueueActionAck(ack);
      if (!queueActionNeedsReport(outcome)) return;
      // T-295: the boundary's own diagnostic survives to the log next to the code,
      // so a refusal is diagnosable without the UI string.
      logger.warn(
        `[v4-pane] queue ${actionLabel} refused: ${ack.status} ${outcome.reasonCode}${
          outcome.detail ? ` -- ${outcome.detail}` : ""
        }`,
      );
      toast(
        intl.formatMessage(
          { id: "chat.queue.actionBlocked" },
          // T-295: the operator is told what the boundary actually said (the
          // launcher's own diagnostic), never only the opaque guard code that
          // used to replace the real reason.
          { action: actionLabel, reason: describeQueueRefusal(outcome) },
        ),
      );
    },
    [intl, toast],
  );

  // T-468: Send Now uses bounded CAS retry (3 attempts). The CLI may return
  // `stale` when a concurrent revision bump hasn't reached the local snapshot.
  // Unlike dispatchConfigCas (which handles config commands), this loop also
  // checks:
  //   - session identity: the snapshot must still belong to the same session
  //   - queue item existence: the item must still be promoted-eligible
  //   - authority gate: a stale ack with an authority guard code is a hard
  //     stop, not a retry (the operator must authorize first)
  const queuePromotionCas = useCallback(
    async (queueItemId: string, idleOnly: boolean, ack: CommandAck): Promise<void> => {
      const label = intl.formatMessage({ id: idleOnly ? "chat.queue.runNow" : "chat.queue.interruptNow" });

      // T-468 REVIEW: a stale ack without revisionAtDecision has no authoritative
      // retry base. Retrying with undefined or a fabricated 0 would replay the
      // SAME stale revision against the same CLI decision point — an unsafe
      // blind resend. Report the uncertain-stale ack and let the operator retry
      // via a fresh click (which re-reads the snapshot revision).
      if (ack.revisionAtDecision === undefined) {
        logger.warn(
          `[v4-pane] sendQueuedNow stale without revisionAtDecision, not retried: ${ack.status} ${ack.reasonCode ?? ""}`,
        );
        reportQueueActionRefusal(label, {
          status: "rejected",
          reasonCode: ack.reasonCode ?? "proto.staleRevision",
          message: ack.message ?? intl.formatMessage({ id: "chat.queue.notice.changed" }),
        });
        return;
      }

      let baseRevision = ack.revisionAtDecision;
      let lastAck: CommandAck = ack;

      // Authority-stale: the CLI returned stale with an authority guard code.
      // Retrying will hit the same gate — report, don't loop.
      if (staleAckIsAuthorityBlocked(ack)) {
        const outcome = classifyQueueActionAck(ack);
        if (queueActionNeedsReport(outcome)) {
          reportQueueActionRefusal(label, ack);
        } else {
          logger.warn(
            `[v4-pane] sendQueuedNow stale-authority, not retried: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
        }
        return;
      }

      for (let attempt = 1; attempt < 3; attempt++) {
        const current = snapshotRef.current;
        if (!current || current.sessionId !== sessionId) {
          // Session identity changed mid-retry — never promote across sessions.
          logger.warn("[v4-pane] sendQueuedNow retry aborted: session identity changed");
          reportQueueActionRefusal(label, {
            status: "rejected",
            reasonCode: "guard.sessionIdentityChanged",
            message: intl.formatMessage({ id: "chat.queue.notice.changed" }),
            revisionAtDecision: baseRevision,
          });
          return;
        }
        // Re-check queue item still exists and is eligible for promotion.
        if (!current.queue.items.some((item) => item.queueItemId === queueItemId)) {
          logger.warn("[v4-pane] sendQueuedNow retry aborted: queue item gone");
          return;
        }

        const retryAck = await dispatchCommand(
          "sendQueuedNow",
          { queueItemId, idleOnly },
          sessionId,
          baseRevision,
        );
        lastAck = retryAck;
        if (retryAck.status !== "stale") {
          if (settleQueueLifecycleRace("sendNow", queueItemId, retryAck)) {
            return;
          }
          // Accepted, rejected, noop, duplicate, or failed — classify and report.
          const outcome = classifyQueueActionAck(retryAck);
          if (queueActionNeedsReport(outcome)) {
            reportQueueActionRefusal(label, retryAck);
          }
          return;
        }
        // Still stale — check authority block before looping again.
        if (staleAckIsAuthorityBlocked(retryAck)) {
          const outcome = classifyQueueActionAck(retryAck);
          if (queueActionNeedsReport(outcome)) {
            reportQueueActionRefusal(label, retryAck);
          }
          return;
        }
        baseRevision = retryAck.revisionAtDecision;
      }

      // Retries exhausted — surface the last stale ack as a refusal.
      logger.warn(`[v4-pane] sendQueuedNow 连续 stale，放弃重试 (queueItemId=${queueItemId})`);
      reportQueueActionRefusal(
        label,
        lastAck.status === "stale"
          ? {
              status: "rejected",
              reasonCode: lastAck.reasonCode ?? "proto.staleRevision",
              message: lastAck.message ?? intl.formatMessage({ id: "chat.queue.notice.changed" }),
              revisionAtDecision: lastAck.revisionAtDecision,
            }
          : lastAck,
      );
    },
    [dispatchCommand, intl, reportQueueActionRefusal, sessionId, settleQueueLifecycleRace],
  );

  const handleSendQueuedNow = useCallback(
    (queueItemId: string, idleOnly: boolean) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // 重复点击没有第二次机会：CLI 已持有 promotion reservation，第二次只会被
      // guard.queueItemReserved 拒绝。锁住直到这次 ACK 回来。
      if (pendingSendNowQueueItemIdRef.current !== null) return;
      const existingItem = current.queue.items.find((item) => item.queueItemId === queueItemId);
      const sourceCommandId = existingItem?.sourceCommandId;
      setPendingSendNowQueueItemId(queueItemId);
      // 用户明确点击“立即发送”时，视觉意图等价于点击“滚动到底部”；command 的
      // reserve/stop/promote 生命周期仍由 CLI 裁决，不把滚动状态混入协议。
      focusTimelineToLatest();
      void dispatchCommand("sendQueuedNow", { queueItemId, idleOnly }, sessionId, current.revision)
        .then((ack) => {
          // T-468: stale with an authority guard code is a hard stop.
          // T-468 REVIEW: stale without revisionAtDecision has no safe retry base,
          // so it is also reported, not blindly retried.
          const canRetry =
            ack.status === "stale" &&
            ack.revisionAtDecision !== undefined &&
            !staleAckIsAuthorityBlocked(ack);
          if (canRetry) {
            return queuePromotionCas(queueItemId, idleOnly, ack);
          } else if (!settleQueueLifecycleRace("sendNow", queueItemId, ack, sourceCommandId)) {
            reportQueueActionRefusal(
              intl.formatMessage({ id: idleOnly ? "chat.queue.runNow" : "chat.queue.interruptNow" }),
              ack,
            );
          }
        })
        .finally(() => {
          if (pendingSendNowQueueItemIdRef.current === queueItemId) {
            setPendingSendNowQueueItemId(null);
          }
        });
    },
    [
      dispatchCommand,
      focusTimelineToLatest,
      intl,
      queuePromotionCas,
      reportQueueActionRefusal,
      sessionId,
      settleQueueLifecycleRace,
    ],
  );

  const pendingGuideQueueItemIdsRef = useRef<Set<string>>(new Set());
  // T-748 / MODE2-37 §12: one temporary condition must not become a stack of
  // identical toasts when the operator clicks again. Identical refusals for the
  // same item are logged but surfaced once per coalescing window.
  const lastGuideRefusalRef = useRef<{ key: string; at: number; suppressed: number } | null>(null);

  const handlePromoteQueueItemToGuide = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // T-743 (M18): double-clicking Suuna must not send duplicate guide promotions.
      if (pendingGuideQueueItemIdsRef.current.has(queueItemId)) return;
      const existingItem = current.queue.items.find((item) => item.queueItemId === queueItemId);
      // T-855: Core refuses a guide for a typed maintenance intent (/compact,
      // a typed goal command such as cc). Never dispatch a promotion that can
      // only come back as guard.queueItemNotGuideable; the row offers run-now.
      if (existingItem && !isQueueItemGuideable(existingItem)) {
        logger.info("[v4-pane] Suuna skipped for a typed queue item", {
          sessionId,
          queueItemId,
          kind: existingItem.kind,
        });
        return;
      }
      pendingGuideQueueItemIdsRef.current.add(queueItemId);
      const sourceCommandId = existingItem?.sourceCommandId;
      // T-738: "Suuna" is non-preemptive. The item keeps its id, text,
      // attachments and position; only its delivery lane moves to guide.
      void (async () => {
        try {
          let ack = await dispatchCommand(
            "promoteQueueItemToGuide",
            { queueItemId },
            sessionId,
            current.revision,
          );
          // T-753: active turns stream tool/row events that bump conversation
          // revision rapidly. Use a bounded CAS retry loop (matching
          // queuePromotionCas) and never silently swallow an exhausted stale ack.
          for (
            let attempt = 0;
            attempt < 3 &&
            ack.status === "stale" &&
            ack.revisionAtDecision !== undefined &&
            !staleAckIsAuthorityBlocked(ack);
            attempt += 1
          ) {
            const latest = snapshotRef.current;
            if (!latest || latest.sessionId !== sessionId) return;
            if (!latest.queue.items.some((item) => item.queueItemId === queueItemId)) return;
            ack = await dispatchCommand(
              "promoteQueueItemToGuide",
              { queueItemId },
              sessionId,
              ack.revisionAtDecision,
            );
          }
          if (ack.status === "noop" && ack.reasonCode === "queue.turnChanged") {
            const latest = snapshotRef.current;
            if (
              latest &&
              latest.sessionId === sessionId &&
              latest.queue.items.some((item) => item.queueItemId === queueItemId)
            ) {
              ack = await dispatchCommand(
                "promoteQueueItemToGuide",
                { queueItemId },
                sessionId,
                latest.revision,
              );
            }
          }
          if (settleQueueLifecycleRace("guide", queueItemId, ack, sourceCommandId)) {
            return;
          }
          if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
            const reportableAck =
              ack.status === "stale"
                ? {
                    status: "rejected",
                    reasonCode: ack.reasonCode ?? "proto.staleRevision",
                    message: ack.message ?? intl.formatMessage({ id: "chat.queue.notice.changed" }),
                    revisionAtDecision: ack.revisionAtDecision,
                  }
                : ack;
            const outcome = classifyQueueActionAck(reportableAck);
            const reasonCode = queueActionNeedsReport(outcome)
              ? outcome.reasonCode
              : reportableAck.status;
            const now = Date.now();
            const key = `${queueItemId}:${reasonCode}`;
            const last = lastGuideRefusalRef.current;
            const duplicate = last !== null && last.key === key && now - last.at < 5_000;
            if (duplicate) {
              lastGuideRefusalRef.current = {
                key,
                at: last.at,
                suppressed: last.suppressed + 1,
              };
              logger.info("[v4-pane] duplicate Suuna refusal coalesced", {
                sessionId,
                queueItemId,
                status: reportableAck.status,
                reasonCode,
                suppressed: last.suppressed + 1,
              });
            } else {
              lastGuideRefusalRef.current = { key, at: now, suppressed: 0 };
              reportQueueActionRefusal(
                intl.formatMessage({ id: "chat.queue.sendNow" }),
                reportableAck,
              );
            }
          }
        } finally {
          pendingGuideQueueItemIdsRef.current.delete(queueItemId);
        }
      })();
    },
    [dispatchCommand, intl, reportQueueActionRefusal, sessionId, settleQueueLifecycleRace],
  );

  const handleReturnQueueItemToQueue = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      void dispatchCommand(
        "returnQueueItemToQueue",
        { queueItemId },
        sessionId,
        current.revision,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
          logger.warn(
            `[v4-pane] returnQueueItemToQueue 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  const handleReorderQueueItem = useCallback(
    (queueItemId: string, beforeQueueItemId: string | null) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      void dispatchCommand(
        "reorderQueueItem",
        { queueItemId, beforeQueueItemId },
        sessionId,
        current.revision,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] reorderQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  const handleAutoResumeQueue = useCallback(async () => {
    const current = snapshotRef.current;
    if (!sessionId || !current || current.queue.autoDrain || current.queue.items.length === 0) {
      return;
    }
    const ack = await executeZaicodeQueueAutoResume({
      sessionId,
      revision: current.revision,
      dispatchCommand: (type, payload, targetSessionId, revision) =>
        dispatchCommand(type, payload, targetSessionId, revision),
    });
    if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
      logger.warn("[v4-pane] autoResumeQueue rejected by host", {
        sessionId,
        status: ack.status,
        reasonCode: ack.reasonCode,
      });
    }
  }, [dispatchCommand, sessionId]);

  const handleManualResumeQueue = useCallback(async () => {
    const current = snapshotRef.current;
    if (!sessionId || !current || current.queue.autoDrain || current.queue.items.length === 0) {
      return;
    }
    // T-301: dispatchCommand("setAutoDrain") is delegated through executeZaicodeQueueManualResume
    const ack = await executeZaicodeQueueManualResume({
      sessionId,
      revision: current.revision,
      dispatchCommand: (type, payload, targetSessionId, revision) =>
        dispatchCommand(
          type === "setAutoDrain" ? "setAutoDrain" : type,
          payload,
          targetSessionId,
          revision,
        ),
    });
    reportQueueActionRefusal(intl.formatMessage({ id: "chat.queue.resume" }), ack as CommandAck);
  }, [dispatchCommand, intl, reportQueueActionRefusal, sessionId]);

  const handleResumeQueue = handleAutoResumeQueue;

  // 配置面 CAS 命令的 stale 重试。模型→思考深度→模式连续操作时，前一条命令的
  // revision bump 可能尚未回流到本地投影，直接用本地 revision 会被 CAS 判 stale。
  // stale ack 带 revisionAtDecision（CLI 当前 revision），用它重试即可收敛（有界 3 次）。
  // m5：目标 = effective session（已绑定会话或草稿预热会话）；投影必须与目标
  // 同源（snapshot.sessionId 校验），防止预热切换瞬间用错 revision。
  const dispatchConfigCas = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      options?: { initialBaseRevision?: number; targetSessionId?: string },
    ): Promise<CommandAck | null> => {
      const targetSessionId =
        options?.targetSessionId ?? sessionId ?? prewarmBindingRef.current?.sessionId ?? null;
      const current = snapshotRef.current;
      if (!targetSessionId) {
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "skipped",
          reasonCode: "no-session",
          at: Date.now(),
        });
        return null;
      }
      // draft 预热会话已经创建、snapshot 尚未投影时，旧逻辑直接跳过
      // 配置 CAS；首发随后沿用 runtime 的 build 缺省。CAS 本身支持 stale revision
      // 回包重试，因此无 snapshot 时从 0 起步也能确定收敛，不能把“未投影”当成功。
      let baseRevision =
        options?.initialBaseRevision ??
        (current?.sessionId === targetSessionId ? current.revision : 0);
      let lastAck: CommandAck | null = null;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const ack = await dispatchCommand(type, payload, targetSessionId, baseRevision);
          lastAck = ack;
          if (ack.status === "stale") {
            baseRevision = ack.revisionAtDecision;
            continue;
          }
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] ${type} 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
          return ack;
        }
        logger.warn(`[v4-pane] ${type} 连续 stale，放弃重试`);
        return lastAck;
      } catch (error) {
        if (isProviderNotReadyError(error)) {
          // provider readiness 竞态被配置 CAS 吞成 null 后，首发会改写成
          // missing-ack，草稿页无法恢复成模型配置引导。确定性启动门禁必须原样上抛。
          throw error;
        }
        // 生产 renderer 日志关闭，异常也进 ack 调试缓冲，避免静默丢失。
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "dispatch-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        logger.warn(`[v4-pane] ${type} 失败: ${String(error)}`);
        return null;
      }
    },
    [dispatchCommand, sessionId],
  );
  zaicodeAlignSessionModelRef.current = async () => {
    if (!isZaicodeProductMode() || !sessionId) return;
    const requested = draftConfigRef.current.modelSelection;
    const config = snapshotRef.current?.config;
    if (!requested || !config) return;
    const routed = routeComposerSelection(requested, modelSelectionView, Date.now());
    if (!routed.fallback && routed.holdUntil) {
      throw new Error("route_unavailable: no eligible trusted free route");
    }
    const selection = routed.selection;
    if (routed.fallback) {
      handleDraftSelectModel(selection.providerId, selection.modelId);
      if (selection.options?.reasoningLevel)
        handleDraftSelectThought(selection.options.reasoningLevel);
    }
    if (config.provider === selection.providerId && config.model === selection.modelId) return;
    const ack = await dispatchConfigCas("switchModelConfig", {
      provider: selection.providerId,
      model: selection.modelId,
      thought: selection.options?.reasoningLevel ?? config.thought ?? "",
    });
    logger.info("[zaicode] replay aligned session model to composer selection", {
      from: `${config.provider}/${config.model}`,
      to: `${selection.providerId}/${selection.modelId}`,
      status: ack?.status ?? "none",
    });
    if (!ack || !["accepted", "noop", "duplicate"].includes(ack.status)) {
      throw new Error(
        `Model switch before retry failed: ${ack?.reasonCode ?? ack?.status ?? "missing acknowledgement"}`,
      );
    }
  };
  const telemetryDraftConfig = draftConfig;
  const ensureDraftPrewarmConfigBeforeSend = useCallback(
    async (targetSessionId: string) => {
      // followupMode 仍是 Session 行为设置；模型与模式属于本次 Submission，随 sendText
      // 原子提交，不能在发送前通过 CAS 改写共享 Session。
      const desiredConfig = buildDraftCreateConfigPayload(
        draftConfigRef.current,
        appFollowupMode,
      ).config;
      if (!desiredConfig) return;
      const projectedConfig =
        snapshotRef.current?.sessionId === targetSessionId ? snapshotRef.current.config : null;

      const requireAcceptedConfigAck = (type: CommandType, ack: CommandAck | null) => {
        if (
          ack &&
          (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate")
        ) {
          return;
        }
        throw new Error(
          `${type} 未在首发前收敛: ${ack?.status ?? "missing-ack"} ${ack?.reasonCode ?? ""}`,
        );
      };

      if (
        desiredConfig.followupMode &&
        desiredConfig.followupMode !== projectedConfig?.followupMode
      ) {
        const ack = await dispatchConfigCas(
          "setFollowupMode",
          { mode: desiredConfig.followupMode },
          { targetSessionId },
        );
        requireAcceptedConfigAck("setFollowupMode", ack);
      }
    },
    [appFollowupMode, dispatchConfigCas, draftConfigRef],
  );
  ensureDraftPrewarmConfigBeforeSendRef.current = ensureDraftPrewarmConfigBeforeSend;

  const followupModeSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const targetSessionId = sessionId ?? prewarmSessionId;
    if (!targetSessionId || !appFollowupMode || snapshotRevision === null) return;
    if (snapshotSessionId !== targetSessionId) return;
    if (snapshotFollowupMode === appFollowupMode) {
      followupModeSyncKeyRef.current = `${targetSessionId}:${appFollowupMode}:synced`;
      return;
    }
    const syncKey = `${targetSessionId}:${appFollowupMode}:${snapshotRevision}`;
    if (followupModeSyncKeyRef.current === syncKey) return;
    followupModeSyncKeyRef.current = syncKey;
    // 交互行为的用户事实源是 app 设置页；v4 投影 followupMode 只是
    // CLI/runtime 同步结果。这里把设置变更补发成既有 setFollowupMode 命令，
    // 避免 composer 再暴露一个同义“追加模式”入口造成上下游分叉。
    void configCommandBarrier.enqueue(() =>
      dispatchConfigCas("setFollowupMode", { mode: appFollowupMode }),
    );
  }, [
    appFollowupMode,
    configCommandBarrier,
    dispatchConfigCas,
    prewarmSessionId,
    sessionId,
    snapshotFollowupMode,
    snapshotRevision,
    snapshotSessionId,
  ]);

  // Composer 选择表达“下一次提交”。点击只更新 renderer intent；Session Selection
  // 在 Submission 真正开跑（Guide 为下一次 model-step）时由 CLI/Core 更新。
  const handleSelectModel = useCallback(
    (modelProvider: string, model: string, sourceModel: ModelSelectionSource | null) => {
      const resolvedProvider =
        modelProvider || draftConfigRef.current.provider || sourceModel?.provider || "";
      logger.debug("[v4-pane] onSelectModel", {
        modelProvider: resolvedProvider,
        model,
        branch: "composer-submission-intent",
      });
      handleDraftSelectModel(resolvedProvider, model);
      // ZAICODE: the model picked here is what START runs next (no hidden engine binding).
      if (isZaicodeProductMode() && adoptZaicodeComposerModel(resolvedProvider, model)) {
        toast(zaicodeActiveText("zaicode.modelSwitch.startRuns", { model }));
      }
      if (sessionId && !readOnly) {
        // T-396: a model switch supersedes any outstanding Effort request -- the level
        // was picked for the old model and the new model has its own scale.
        liveEffortSwitchSeqRef.current += 1;
        setLiveEffortSwitch({
          sessionId: null,
          requested: null,
          acknowledged: false,
          unsupported: false,
          error: null,
        });
        setLiveHotSwitchState({
          requestedProvider: resolvedProvider,
          requestedModel: model,
          status: "switching",
        });
        const switchFlight = configCommandBarrier.enqueue(() =>
          dispatchConfigCas("switchModelConfig", {
            provider: resolvedProvider,
            model,
            thought: draftConfigRef.current.thought ?? "",
          }),
        );
        const switchSeq = ++liveModelSwitchSeqRef.current;
        // Clear the pending target only when it is still THIS switch. A slow first switch
        // settling after a second one must not erase the newer target (the Effort pick
        // would then fall back to the stale snapshot model).
        const settleSwitchTarget = (ok: boolean): boolean => {
          const current = liveModelSwitchTargetRef.current;
          if (
            switchSeq === liveModelSwitchSeqRef.current &&
            current?.sessionId === sessionId &&
            current.provider === resolvedProvider &&
            current.model === model
          ) {
            liveModelSwitchTargetRef.current = null;
          }
          return ok;
        };
        liveModelSwitchTargetRef.current = {
          sessionId,
          provider: resolvedProvider,
          model,
          settled: switchFlight.then(
            (ack) =>
              settleSwitchTarget(
                Boolean(ack && ["accepted", "noop", "duplicate"].includes(ack.status)),
              ),
            () => settleSwitchTarget(false),
          ),
        };
        void switchFlight
          .then((ack) => {
            if (!zaicodeLiveSwitchAckIsCurrent(switchSeq, liveModelSwitchSeqRef.current)) return;
            if (ack && ["accepted", "noop", "duplicate"].includes(ack.status)) {
              setLiveHotSwitchState((prev) => ({
                ...prev,
                status: "applied",
              }));
              // Brief confirmation only; the inline strip collapses to nothing
              // once requestedModel clears below. No banner space is reserved.
              toast(zaicodeActiveText("zaicode.modelSwitch.switched", { model }), {
                durationMs: 2500,
              });
              setTimeout(() => {
                setLiveHotSwitchState((prev) =>
                  prev.status === "applied"
                    ? { requestedProvider: null, requestedModel: null, status: "idle" }
                    : prev,
                );
              }, 2600);
            } else {
              setLiveHotSwitchState((prev) => ({
                ...prev,
                status: "failed",
                error: ack?.reasonCode ?? ack?.status ?? "rejected",
              }));
            }
          })
          .catch((err) => {
            settleSwitchTarget(false);
            if (!zaicodeLiveSwitchAckIsCurrent(switchSeq, liveModelSwitchSeqRef.current)) return;
            setLiveHotSwitchState((prev) => ({
              ...prev,
              status: "failed",
              error: err instanceof Error ? err.message : String(err),
            }));
          });
      }
    },
    [
      configCommandBarrier,
      dispatchConfigCas,
      draftConfigRef,
      handleDraftSelectModel,
      readOnly,
      sessionId,
    ],
  );

  // T-396: a live Effort change is a command against the session, not only a draft edit.
  // The plan decides whether the runtime needs to hear about it; the strip is then read
  // from the projection, so an accepted ACK alone never renders as "applied".
  const handleSelectThought = useCallback(
    (thought: string, _modelContext: { provider: string; model: string }) => {
      handleDraftSelectThought(thought);
      // Only this session's projection may name the provider/model to switch: a stale
      // snapshot from the previous session would send another session's model identity.
      // A model switch still in flight outranks the projection -- the projection has not
      // caught up yet, and naming the old model here would revert that switch.
      const projected = snapshotRef.current;
      const projectedConfig = projected?.sessionId === sessionId ? projected.config : undefined;
      const pendingModel =
        liveModelSwitchTargetRef.current?.sessionId === sessionId
          ? liveModelSwitchTargetRef.current
          : null;
      const targetProvider = pendingModel?.provider ?? projectedConfig?.provider ?? null;
      const targetModel = pendingModel?.model ?? projectedConfig?.model ?? null;
      // While the model switch is in flight its ACK is the authoritative outcome; the
      // level it carries is still the pre-switch one, so a pending thought command must
      // wait for that ACK before it can name the right model identity.
      const plan = zaicodeEffortSwitchPlan({
        sessionId,
        readOnly,
        thought,
        liveProvider: targetProvider,
        liveModel: targetModel,
        pinnedThought: pendingModel ? null : (projectedConfig?.thought ?? null),
        supportedThoughtLevels: pendingModel ? [] : (projectedConfig?.thoughtLevels ?? []),
      });
      if (plan.kind === "draft") return;
      if (plan.kind === "unsupported") {
        setLiveEffortSwitch((prev) => ({
          ...prev,
          sessionId,
          requested: plan.thought,
          acknowledged: false,
          unsupported: true,
          error: null,
        }));
        return;
      }
      const seq = ++liveEffortSwitchSeqRef.current;
      setLiveEffortSwitch({
        sessionId,
        requested: plan.thought,
        acknowledged: false,
        unsupported: false,
        error: null,
      });
      // Same barrier as sendText: a send queued right after the pick must not reach the
      // runtime before the switch does, or it would run the old level one last time.
      // An in-flight model switch is awaited rather than barrier-ordered, because that
      // switch does not ride the barrier. If it was rejected, the thought must not be
      // sent against the rejected model: that would turn an Effort pick into a model
      // switch the operator never got.
      void configCommandBarrier
        .enqueue(async () => {
          if (pendingModel) {
            const applied = await pendingModel.settled;
            if (!applied) {
              if (zaicodeLiveSwitchAckIsCurrent(seq, liveEffortSwitchSeqRef.current)) {
                setLiveEffortSwitch((prev) => ({
                  ...prev,
                  acknowledged: true,
                  error: "the model switch it belongs to was rejected",
                }));
              }
              return null;
            }
          }
          return dispatchConfigCas("switchModelConfig", {
            provider: targetProvider ?? "",
            model: targetModel ?? "",
            thought: plan.thought,
          });
        })
        .then((ack) => {
          if (!ack) return;
          if (!zaicodeLiveSwitchAckIsCurrent(seq, liveEffortSwitchSeqRef.current)) return;
          if (ack && ["accepted", "noop", "duplicate"].includes(ack.status)) {
            setLiveEffortSwitch((prev) => ({ ...prev, acknowledged: true, error: null }));
            return;
          }
          setLiveEffortSwitch((prev) => ({
            ...prev,
            acknowledged: true,
            error: ack?.reasonCode ?? ack?.status ?? "rejected",
          }));
        })
        .catch((err) => {
          if (!zaicodeLiveSwitchAckIsCurrent(seq, liveEffortSwitchSeqRef.current)) return;
          setLiveEffortSwitch((prev) => ({
            ...prev,
            acknowledged: true,
            error: err instanceof Error ? err.message : String(err),
          }));
        });
    },
    [configCommandBarrier, dispatchConfigCas, handleDraftSelectThought, readOnly, sessionId],
  );

  // T-396: the pending model target and the effort strip are only valid for the session
  // that set them. A previous session's "APPLIED"/"REJECTED" must not sit over a new one.
  useEffect(() => {
    if (liveModelSwitchTargetRef.current?.sessionId !== sessionId) {
      liveModelSwitchTargetRef.current = null;
    }
    liveEffortSwitchSeqRef.current += 1;
    setLiveEffortSwitch((prev) =>
      prev.sessionId === sessionId || prev.requested === null
        ? prev
        : {
            sessionId: null,
            requested: null,
            acknowledged: false,
            unsupported: false,
            error: null,
          },
    );
  }, [sessionId]);

  // T-396: once the projection carries the requested level the switch is proven, so the
  // strip collapses after a brief confirmation instead of reserving space forever.
  // A rejection stays until the next pick, exactly like the model-switch strip.
  useEffect(() => {
    const requested = liveEffortSwitch.requested?.trim();
    if (!requested || liveEffortSwitch.error || liveEffortSwitch.unsupported) return;
    if (snapshot?.sessionId !== sessionId || snapshot.config.thought.trim() !== requested) return;
    const timer = setTimeout(() => {
      setLiveEffortSwitch((prev) =>
        prev.requested?.trim() === requested
          ? {
              sessionId: prev.sessionId,
              requested: null,
              acknowledged: false,
              unsupported: false,
              error: null,
            }
          : prev,
      );
    }, 2600);
    return () => clearTimeout(timer);
  }, [
    liveEffortSwitch.error,
    liveEffortSwitch.requested,
    liveEffortSwitch.unsupported,
    sessionId,
    snapshot?.config.thought,
    snapshot?.sessionId,
  ]);

  useEffect(() => {
    if (!isZaicodeProductMode() || !focused || readOnly) return;
    return subscribeZaicodeComposerModel(workspaceKey, (selection) => {
      handleSelectModel(selection.providerId, selection.modelId, null);
      if (selection.reasoningLevel) {
        handleSelectThought(selection.reasoningLevel, {
          provider: selection.providerId,
          model: selection.modelId,
        });
      }
    });
  }, [focused, readOnly, workspaceKey, handleSelectModel, handleSelectThought]);

  const handleRecoverCustomModelSelection = useCallback(
    async (value: string, sourceModel: ModelSelectionSource | null) => {
      const decoded = decodeCustomModelValue(value);
      if (!decoded?.providerId) {
        return;
      }
      const displayProvider = provider ?? ZCODE_AGENT_PROVIDER;
      let modelValue = value;
      if (!decoded.modelName) {
        const fallbackModel =
          modelSelectionView?.providers.find(
            (candidate) => candidate.providerId === decoded.providerId,
          )?.models[0]?.modelId ?? (modelSelectionView ? null : undefined);
        if (!fallbackModel) {
          logger.warn("[v4-pane] custom provider 恢复跳过：provider 没有可用模型", {
            customProviderId: decoded.providerId,
            workspacePath,
          });
          return;
        }
        modelValue = encodeCustomModelValue(decoded.providerId, fallbackModel);
      }
      const modelSelection = parseModelPickerValue(modelValue);
      // Bug 原因：configOptions error 的 custom provider 选择绕过普通 onSelectModel；
      // 已绑定任务仍复用同一提示入口，草稿态由入口统一静默。
      showModelChangeNotice(sourceModel, {
        provider: modelSelection.providerId,
        model: modelSelection.modelId,
      });
      const store = useZCodeSessionStore.getState();
      store.setModelSelectionResolution(
        workspacePath,
        {
          selectedSupplierKey: buildCustomSupplierKey(decoded.providerId),
          isGhostSupplier: false,
          supplierMismatchReason: null,
        },
        workspaceIdentity,
      );
      store.setConfigOptionsStatus(workspacePath, "loading", workspaceIdentity);
      logger.info("[v4-pane] configOptions error custom provider recovery start", {
        modelId: modelSelection.modelId,
        providerId: modelSelection.providerId,
        workspaceIdentity: workspaceIdentity ?? null,
        workspacePath,
      });

      try {
        await zcodeTaskService.restartWorkspaceProcess({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          bumpRuntimeEpoch: true,
        });

        const prepareResult = await prepareWorkspaceWithZCodeSessionService({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          zcodeSessionService,
        });
        handleDraftSelectModel(modelSelection.providerId, modelSelection.modelId);
        store.setConfigOptions(workspacePath, prepareResult.configOptions ?? [], workspaceIdentity);
        store.setConfigOptionsStatus(workspacePath, "ready", workspaceIdentity);
        store.setSlashCommands(workspacePath, prepareResult.slashCommands ?? [], workspaceIdentity);
        logger.info("[v4-pane] configOptions error custom provider recovery done", {
          configOptionsCount: prepareResult.configOptions?.length ?? 0,
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
      } catch (error) {
        store.setConfigOptionsStatus(workspacePath, "error", workspaceIdentity);
        logger.warn("[v4-pane] configOptions error custom provider recovery failed", {
          error: error instanceof Error ? error.message : String(error),
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
        throw error;
      }
    },
    [
      provider,
      handleDraftSelectModel,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspacePath,
      zcodeSessionService,
      zcodeTaskService,
    ],
  );

  // 模式与模型一样属于下一次 Submission；选择时只更新 Composer。
  const handleSwitchMode = useCallback(
    (mode: string) => {
      handleDraftSwitchMode(mode);
    },
    [handleDraftSwitchMode],
  );

  // context usage 面板的压缩入口（命令文本 = "/compact"，复用 slash 解析路径）。
  const handleSendCompressionCommand = useCallback(
    (command: string) => {
      if (!sessionId) return;
      const parsed = parseV4VisibleSlashCommand(command);
      if (!parsed) return;
      void dispatchSlashCommand(parsed, sessionId, snapshotRef.current?.revision, undefined);
    },
    [dispatchSlashCommand, sessionId],
  );

  // 误停排障需要区分按钮与 Esc；普通 info 在生产禁用，必须走生命周期日志。
  const handleStop = useCallback(
    (source: "button" | "escape") => {
      const current = snapshotRef.current;
      if (!sessionId || !current?.control.canStop) {
        logger.lifecycle.info("[v4-pane] stop 命令被跳过（无可停执行）", {
          source,
          sessionId: sessionId ?? "",
        });
        return;
      }
      const foregroundExecutionId = current.control.activeWorks.find(
        (work) => work.foregroundExecutionId,
      )?.foregroundExecutionId;
      logger.lifecycle.info("[v4-pane] stop 命令发出", {
        source,
        sessionId,
        foregroundExecutionId: foregroundExecutionId ?? "",
      });
      // SRC-081: Stop ends the working streak now; continuing after a model change starts from 0.
      zaicodeRunClock.end(sessionId);
      void dispatchCommand(
        "stop",
        foregroundExecutionId ? { expectedForegroundExecutionId: foregroundExecutionId } : {},
        sessionId,
      ).catch((error) => {
        logger.lifecycle.warn(`[v4-pane] stop 失败: ${String(error)}`);
      });
    },
    [dispatchCommand, sessionId],
  );

  const handlePauseGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.pauseGoal.allowed) return;
    void dispatchCommand("pauseGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] pauseGoal 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId]);

  // ZAICODE CLEAR (in place): the composer strip asks this pane to empty its session.
  // T-562: the click is a session-scoped OPERATION, so a second click joins the
  // live one instead of replacing it, and the phase the operator sees is settled
  // by the Host ACK (clearing) and by the authoritative projection (verified) --
  // never by the click itself.
  const zaicodeClearOperation = useZaicodeClearSession((state) =>
    sessionId ? state.operations[sessionId] : undefined,
  );
  const claimZaicodeClear = useZaicodeClearSession((state) => state.claim);
  const settleZaicodeClear = useZaicodeClearSession((state) => state.settle);
  const armZaicodeAfterClear = useZaicodeAfterClear((state) => state.arm);
  const clearProjectionRevision = snapshot?.sessionId === sessionId ? snapshot.revision : null;
  useEffect(() => {
    if (readOnly || !sessionId || !zaicodeClearOperation) return;
    if (zaicodeClearOperation.sessionId !== sessionId) return;
    if (zaicodeClearOperation.phase !== "requested") return;
    // Atomic claim: two panes showing the same session cannot dispatch twice.
    const claimed = claimZaicodeClear(sessionId);
    if (!claimed) return;
    logger.info("[zaicode] CLEAR: emptying the session in place", {
      sessionId,
      operationId: claimed.operationId,
    });
    void dispatchCommand("clearConversation", {}, sessionId)
      .then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(
            `[zaicode] clearConversation rejected: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
          settleZaicodeClear(sessionId, claimed.operationId, "failed", {
            reason: "rejected",
            detail: ack.message ?? ack.reasonCode ?? ack.status,
          });
          return;
        }
        // An already empty session is a confirmed empty conversation, not an
        // operation that still has to wait for a projection change.
        settleZaicodeClear(
          sessionId,
          claimed.operationId,
          ack.status === "noop" ? "verified" : "clearing",
          {
            projectionRevisionAtDispatch: clearProjectionRevision ?? undefined,
            // T-562 C3: 派发时尚无投影时，Host 的决策 revision 就是唯一可信基线。
            baselineRevisionAtAdmission: ack.revisionAtDecision,
            // T-562 C2: 确认窗口从受理起算，前台抢占的时间不算在内。
            admittedAt: Date.now(),
          },
        );
        // T-318: only a cleared session gets the follow-up goal; a refused clear
        // must not fire the command into a session the operator asked to wipe.
        // T-562 C4: 读**当前**在途记录的 after，而不是认领时的快照——认领之后
        // 到达的 Shift+START 也必须跟着这次 CLEAR 走。
        const followUpAfterClear =
          useZaicodeClearSession.getState().operations[sessionId]?.after ?? claimed.after;
        if (ack.status === "noop" && followUpAfterClear) {
          armZaicodeAfterClear(sessionId, followUpAfterClear);
        }
      })
      .catch((error) => {
        logger.warn(`[zaicode] clearConversation failed: ${String(error)}`);
        settleZaicodeClear(sessionId, claimed.operationId, "failed", {
          reason: "transport",
          detail: error instanceof Error ? error.message : String(error),
        });
      });
  }, [
    armZaicodeAfterClear,
    claimZaicodeClear,
    clearProjectionRevision,
    dispatchCommand,
    readOnly,
    sessionId,
    settleZaicodeClear,
    zaicodeClearOperation,
  ]);

  // Confirmation half: the operation only becomes `verified` when a NEWER
  // authoritative projection holds no rows. The old history never counts as
  // the cleared state, and the Shift+START goal waits for this point.
  const clearProjectionTotalCount = snapshot?.rows.totalCount ?? null;
  useEffect(() => {
    if (!sessionId || !zaicodeClearOperation) return;
    if (zaicodeClearOperation.phase !== "clearing") return;
    const projection =
      snapshot && clearProjectionTotalCount !== null
        ? { revision: snapshot.revision, totalCount: clearProjectionTotalCount }
        : null;
    if (!isZaicodeClearProjectionVerified(zaicodeClearOperation, projection)) return;
    settleZaicodeClear(sessionId, zaicodeClearOperation.operationId, "verified");
    const after = zaicodeClearOperation.after;
    if (after) {
      logger.info("[zaicode] CLEAR verified: handing the follow-up command to the composer", {
        sessionId,
        operationId: zaicodeClearOperation.operationId,
      });
      armZaicodeAfterClear(sessionId, after);
    }
  }, [
    armZaicodeAfterClear,
    clearProjectionTotalCount,
    sessionId,
    settleZaicodeClear,
    snapshot,
    zaicodeClearOperation,
  ]);

  const handleResumeGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.resumeGoal.allowed) return;
    void dispatchCommand("resumeGoal", {}, sessionId, current.revision).then((ack) => {
      reportQueueActionRefusal(intl.formatMessage({ id: "chat.queue.resume" }), ack);
    });
  }, [dispatchCommand, intl, reportQueueActionRefusal, sessionId]);

  // composer parity：Esc → stop（旧 useChatViewEffects「Escape 停止生成」语义保真：
  // 事件路径含 dialog / defaultPrevented 时跳过；mention/slash 面板打开时 Lexical 已
  // preventDefault，本 handler 自然让路）。仅 focused pane 监听：
  // 「stop 等危险操作永远作用于明确的 pane，快捷键走 focused pane」。
  useEffect(() => {
    if (!focused || readOnly) return;
    if (!sessionId || !snapshot?.control.canStop) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (shouldIgnoreEscapeForStopGeneration(event)) return;
      event.preventDefault();
      handleStop("escape");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [focused, handleStop, readOnly, sessionId, snapshot?.control.canStop]);

  // handleStop 带 source 参数（button / escape 两个调用点），但 ConversationComposer 是 memo：
  // 直接写 onStop={() => handleStop("button")} 每次 render 都换引用，memo 白做，而 composer
  // 恰好是每次输入都可能重渲染的组件。这里固定 button 版的引用，不动 handleStop 的双入口设计。
  const handleStopFromButton = useCallback(() => handleStop("button"), [handleStop]);

  const handleRetrySubscribe = useCallback(() => {
    // Handoff 31 (§2/§4): operator Reconnect clears durable Auto Continue
    // quarantine for this session and invokes live Host cold-resume recovery
    // (including orphan-message & alternate-root DB inspection).
    if (sessionId) clearZaicodeContinueIncidentForSession(sessionId);
    void lease?.store.retry();
  }, [lease, sessionId]);

  const survivingBrief = useZaicodeSessionBriefs((s) =>
    sessionId ? (s.sessions.find((item) => item.sessionId === sessionId) ?? null) : null,
  );
  const survivingHomeRow = useZaicodeHomeProjects((s) => {
    const key = workspaceIdentity ?? workspacePath;
    return s.rows[key] ?? Object.values(s.rows).find((row) => row.path === workspacePath) ?? null;
  });
  const survivingSessionMetadata = useMemo(() => {
    if (!survivingBrief && !survivingHomeRow?.phase && !survivingHomeRow?.lastAction) return null;
    return {
      title: survivingBrief?.title ?? null,
      updatedAt: survivingBrief?.updatedAt ?? null,
      saipenPhase: survivingHomeRow?.phase ?? null,
      saipenTicket: survivingHomeRow?.lastAction ?? null,
    };
  }, [survivingBrief, survivingHomeRow]);

  // T-748 / MODE2-37 §3+§5: the Host answered `sessionNotFound` only after its
  // bounded recovery could not restore the transcript and every applicable
  // storage source was actually inspected. That is the one case where the
  // operator must not be parked on a dead-end panel: open a fresh chat in the
  // same project instead. The claim is durable so remounts, reconnects and
  // restarts cannot mint a second replacement, and the original record is left
  // untouched (recovery, diagnostics and surviving metadata stay available).
  const autoFreshChatClaimedRef = useRef<Set<string>>(new Set());
  const confirmedMissingSession =
    sessionId !== null &&
    !readOnly &&
    !selectionSideChat &&
    state.status === "error" &&
    isSessionNotFoundSubscriptionFault(state.lastError);
  const autoFreshChatEligible = confirmedMissingSession && typeof onSessionDeleted === "function";
  useEffect(() => {
    if (!autoFreshChatEligible || sessionId === null) return;
    if (autoFreshChatClaimedRef.current.has(sessionId)) return;
    autoFreshChatClaimedRef.current.add(sessionId);
    const claim = resolveZaicodeSessionFallbackNavigation({
      sessionId,
      workspacePath,
      workspaceIdentity,
      observedUpdatedAt: survivingSessionMetadata?.updatedAt ?? null,
      saipenPhase: survivingSessionMetadata?.saipenPhase ?? null,
      saipenTicket: survivingSessionMetadata?.saipenTicket ?? null,
    });
    const recovery = {
      incidentId: claim.action === "open_draft" ? claim.incidentId : claim.prior.incidentId,
      originalSessionId: sessionId,
    };
    if (!claim.claimed) {
      if (claim.action === "open_replacement" && claim.replacementSessionId) {
        logger.info(
          "[v4-pane] confirmed-missing session already replaced; opening existing replacement conversation",
          {
            sessionId,
            replacementSessionId: claim.replacementSessionId,
            replacedAt: claim.prior?.replacedAt ?? null,
            workspacePath,
          },
        );
        if (onSelectReplacementSession) {
          onSelectReplacementSession(claim.replacementSessionId);
        } else {
          // The shell may not have wired the dedicated selector; selecting the
          // existing replacement through the session-open path is still safe and
          // never opens a duplicate draft.
          onSessionCreated?.(claim.replacementSessionId, null);
        }
        return;
      }
      logger.info(
        "[v4-pane] confirmed-missing session already claimed without persisted replacement; opening usable project draft",
        {
          sessionId,
          replacedAt: claim.prior?.replacedAt ?? null,
          workspacePath,
        },
      );
      onSessionDeleted?.(recovery);
      return;
    }
    logger.warn("[v4-pane] confirmed-missing session; opening a fresh chat in the same project", {
      sessionId,
      workspacePath,
      saipenTicket: survivingSessionMetadata?.saipenTicket ?? null,
    });
    onSessionDeleted?.(recovery);
  }, [
    autoFreshChatEligible,
    sessionId,
    survivingSessionMetadata?.updatedAt,
    survivingSessionMetadata?.saipenPhase,
    survivingSessionMetadata?.saipenTicket,
    workspaceIdentity,
    workspacePath,
    onSelectReplacementSession,
    onSessionCreated,
    onSessionDeleted,
  ]);

  // loadOlder 触发（接近顶部自动预取）。store 内部单飞防重入。
  const handleLoadOlder = useCallback(() => {
    return lease?.store.loadOlder();
  }, [lease]);
  const handleReturnToLatest = useCallback(() => lease?.store.releaseHistory(), [lease]);

  const handleLoadAllOlder = useCallback(() => {
    return lease
      ? lease.store.loadAllOlder()
      : Promise.resolve({
          status: "stale" as const,
          logEpoch: snapshot?.logEpoch ?? "unknown",
        });
  }, [lease, snapshot?.logEpoch]);

  useEffect(() => {
    if (!shareActive || !sessionId || !hasOlderRows(snapshot)) return;
    const key = `${sessionId}:${snapshot?.logEpoch ?? "unknown"}`;
    if (shareHydratedSessionRef.current === key) return;
    shareHydratedSessionRef.current = key;
    void handleLoadAllOlder().catch((error) => {
      shareHydratedSessionRef.current = null;
      logger.warn("[conversation-share] 补齐分享目录失败", { error });
    });
  }, [handleLoadAllOlder, sessionId, shareActive, snapshot]);

  useEffect(() => {
    if (
      !sessionId ||
      !lease?.store ||
      !shouldAutoLoadIncompleteLeadingTurn(snapshot, state.loadingOlder)
    ) {
      return;
    }
    const firstRowId = snapshot?.rows.window[0]?.rowId;
    if (firstRowId === undefined) return;
    const cursorKey = `${sessionId}:${state.subscriptionId ?? "connecting"}:${firstRowId}`;
    if (autoLoadIncompleteTurnCursorRef.current === cursorKey) return;
    autoLoadIncompleteTurnCursorRef.current = cursorKey;

    // snapshotTailWindowRows 按 row 截尾，可能把一个长 turn 的 header/user
    // 留在窗口外。旧 UI 只在 scroll 事件到达顶边时 loadOlder；内容不足一屏或 scrollTop
    // 已经为 0 时不会再产生事件，于是只渲染 assistant，必须先下滚再上滚。检测到首 turn
    // 缺 header 后立即逐窗补齐；cursor 去重避免空 range 或失败时 effect 自旋。
    logger.debug("[v4-pane] 冷快照首 turn 不完整，自动补拉更早行", {
      firstRowId,
      sessionId,
      turnId: snapshot?.rows.window[0]?.turnId,
    });
    void lease.store.loadOlder(undefined, true);
  }, [lease, sessionId, snapshot, state.loadingOlder, state.subscriptionId]);

  // subscribe ACK 会先把 store 置 live，initial snapshot 稍后才到；只看
  // status 会在无投影窗口提前启用编辑器。正式 session 必须等首个 snapshot 才可输入。
  const connecting = sessionId !== null && (state.status === "connecting" || snapshot === null);
  const errored = sessionId !== null && state.status === "error";
  // T-294 (SRC-207)：订阅失效不等于投影失效。手里还有一份已落地的权威投影时，正文区
  // 保留历史正文 + 断开横幅；只有连 last-good 都没有时才整屏换成错误面板。
  const subscriptionSurface = resolveConversationSubscriptionSurface({
    status: state.status,
    snapshot,
    // 是否可信由 store 的「已应用过权威投影」事实裁决，不用行数启发式：
    // 合法空投影必须可信，未验证的非空投影必须不可信。
    projectionVerified: state.projectionVerified,
  });
  // T-748 / MODE2-37 §4: a temporary storage condition (locked/denied/failed
  // restore) is a waiting state, not a dead end. It keeps the nonblocking banner
  // surface so the automatic retry and the composer stay reachable.
  const subscriptionBodySurface =
    sessionId !== null &&
    state.status === "error" &&
    isSessionStorageUnavailableSubscriptionFault(state.lastError)
      ? "fault-banner"
      : subscriptionSurface;
  const subscriptionDiagnostics = lease?.store?.getSubscriptionDiagnostics?.() ?? null;
  // 已选中会话但一份投影都还没有时，正文区显示真实阶段而不是空白。
  const conversationOpenStage = resolveConversationOpenStage({
    status: state.status,
    hasSnapshot: snapshot !== null,
    recoveryAttempts: subscriptionDiagnostics?.recoveryAttempts ?? 0,
  });
  useSessionSubscriptionErrorTelemetry({
    supervisor: conversationTelemetry,
    sessionId,
    lastError: state.lastError,
    visible: errored && telemetryVisible && conversationTelemetryForegroundEnabled,
  });
  const isDraft = sessionId === null;
  const authoritativeSessionReady = Boolean(
    !isDraft && sessionLeaseReady && state.status === "live",
  );
  // retry 的产品裁决属于行级权威投影。这里仅提供命令能力，入口是否展示
  // 完全读取 row.actions.canRetry，禁止再用 pane phase 形成第二套 guard。
  // 在 warm 快照但 live 订阅尚未建立时保持禁用，防止非权威命令落空。
  const retryActionsEnabled = !readOnly && !selectionSideChat && authoritativeSessionReady;
  // fork 可用性完全由 row.actions.canFork（CLI stable resolver 投影）裁决；pane 只提供命令回调。
  const forkActionsEnabled = !readOnly && !selectionSideChat && authoritativeSessionReady;
  // editUserQuery 已由 command 层防御 latest real user query，并在 running
  // 提交时先 stop barrier 再 rewind/rerun；UI 不应再用 completed gate 把入口整轮隐藏。
  const editActionsEnabled = !readOnly && !selectionSideChat && authoritativeSessionReady;
  // 滚动恢复必须使用与 sessionId 匹配的 projection（支持 warmSnapshot 与 live 统一派生）。
  const timelineSnapshot = !isDraft && snapshot?.sessionId === sessionId ? snapshot : null;
  const shareHandoverContext =
    snapshot?.sharedContextImport && "contextId" in snapshot.sharedContextImport
      ? snapshot.sharedContextImport
      : null;
  // 导入的分享对话：读取落盘的公开 rows 用于会话顶部的只读块。
  // 分享页可能过期或未上线，所以只读本地副本，不回源。
  const [importedShare, setImportedShare] = useState<ImportedConversationShare | null>(null);
  const importedShareContextId =
    shareHandoverContext && shareHandoverContext.status !== "discarded"
      ? shareHandoverContext.contextId
      : null;
  useEffect(() => {
    if (!importedShareContextId) {
      setImportedShare(null);
      return;
    }
    let disposed = false;
    void conversationShareService
      .getImportedConversation({
        workspacePath,
        contextId: importedShareContextId,
      })
      .then((imported) => {
        if (disposed) return;
        setImportedShare(imported);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        // 只读块是增强，读不到就不渲染，不打断会话。
        logger.warn("[conversation-share] 读取导入的分享对话失败", { error });
        setImportedShare(null);
      });
    return () => {
      disposed = true;
    };
  }, [conversationShareService, importedShareContextId, workspacePath]);
  // normalizeConversationShareMarkdown 在 artifactNames 里找不到匹配名字时，会把正文里的
  // 文件引用替换成空字符串（直接删掉）。不接这份映射，只读块里的文件引用会静默消失。
  const importedShareArtifactNames = useMemo(
    () =>
      new Map(
        (importedShare?.artifacts ?? []).map((artifact) => [
          artifact.artifactId,
          artifact.displayName,
        ]),
      ),
    [importedShare],
  );
  const importedShareArtifactWorkspaceRelativePaths = useMemo(() => {
    const entries: Array<[string, string]> = [];
    for (const artifact of importedShare?.artifacts ?? []) {
      if (artifact.workspaceRelativePath) {
        entries.push([artifact.artifactId, artifact.workspaceRelativePath]);
      }
    }
    return new Map(entries);
  }, [importedShare]);
  useLayoutEffect(() => {
    if (
      !timelineBottomRequest ||
      timelineBottomRequest.taskId !== sessionId ||
      !importedShare ||
      importedShare.contextId !== importedShareContextId
    ) {
      return;
    }
    // 分享块是异步挂载的；请求保留到目标 task 与本地副本都就绪，再在布局稳定后消费。
    const scrollToBottom = () => {
      const action = timelineScrollToBottomRef.current;
      if (!action) return false;
      action();
      return true;
    };
    let secondFrame: number | null = null;
    const firstFrame = window.requestAnimationFrame(() => {
      scrollToBottom();
      secondFrame = window.requestAnimationFrame(() => {
        if (!scrollToBottom()) return;
        useZCodeSessionStore
          .getState()
          .clearTimelineBottomRequest(
            workspacePath,
            timelineBottomRequest.requestId,
            workspaceIdentity,
          );
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== null) window.cancelAnimationFrame(secondFrame);
    };
  }, [
    importedShare,
    importedShareContextId,
    sessionId,
    timelineBottomRequest,
    workspaceIdentity,
    workspacePath,
  ]);
  const handleOpenImportedShareUrl = useCallback(() => {
    if (!shareHandoverContext || !onOpenBrowserUrl) return;
    // 持久化的是规范 /cn/share/ 路径；展示/打开时才按界面语言本地化。
    onOpenBrowserUrl(localizeConversationShareUrl(shareHandoverContext.shareUrl, locale));
  }, [locale, onOpenBrowserUrl, shareHandoverContext]);
  const initialDraftConfigForDiagnostics = isDraft ? resolveInitialDraftConfig() : undefined;
  // CLI V4 projection 是 running/count/manifest 的唯一权威；renderer 不再在 spawn
  // 事件后另发查询拼接第二份状态，避免并发 child 的 in-flight refresh 丢更新。
  const subagents = snapshot?.subagents ?? EMPTY_SUBAGENT_PROJECTION;
  useEffect(() => {
    if (!sessionId || subagents.revision === 0 || !onSyncSubagentSessionTabs) return;
    onSyncSubagentSessionTabs({
      rootSessionId: rootSessionId ?? sessionId,
      parentSessionId: sessionId,
      validChildSessionIds: subagents.childSessionIds,
    });
  }, [
    onSyncSubagentSessionTabs,
    rootSessionId,
    sessionId,
    subagents.childSessionIds,
    subagents.revision,
  ]);
  useEffect(() => {
    if (!selectionSideChat || !sessionId) return;
    setSelectionSideChatBlocked(sessionId, Boolean(blockingInteractionId));
    return () => setSelectionSideChatBlocked(sessionId, false);
  }, [blockingInteractionId, selectionSideChat, sessionId]);
  const isOfficeMode = useIsOfficeMode();
  const statusPanelModel = useMemo(
    () =>
      buildConversationStatusPanelModel({
        isOfficeMode,
        workspacePath,
        gitSummary,
        gitDirtyFileCount,
        gitWorktreeChangeSummary,
        goal: selectionSideChat ? null : (snapshot?.goal ?? null),
        sessionPlans: state.sessionPlans,
        plan: snapshot?.plan ?? null,
        backgroundWorks: snapshot?.backgroundWorks ?? [],
        runningSubagents: subagents.running,
        workflowRuns: snapshot?.workflowRuns?.runs ?? [],
      }),
    [
      isOfficeMode,
      gitDirtyFileCount,
      gitSummary,
      gitWorktreeChangeSummary,
      snapshot?.backgroundWorks,
      snapshot?.goal,
      snapshot?.plan,
      snapshot?.workflowRuns,
      state.sessionPlans,
      selectionSideChat,
      subagents.running,
      workspacePath,
    ],
  );
  const runningBackgroundWorkCount =
    statusPanelModel.runningBashWorks.length +
    statusPanelModel.runningSubagentWorks.length +
    statusPanelModel.runningWorkflowRuns.length;
  const runningTerminalCount = statusPanelModel.runningBashWorks.length;
  const runningAgentCount = statusPanelModel.runningSubagentWorks.length;
  const runningWorkflowCount = statusPanelModel.runningWorkflowRuns.length;
  useEffect(() => {
    setTerminalSectionOpen(false);
    setAgentSectionOpen(false);
    setWorkflowSectionOpen(false);
  }, [sessionId]);
  useEffect(() => {
    if (runningTerminalCount === 0) {
      setTerminalSectionOpen(false);
    }
  }, [runningTerminalCount]);
  useEffect(() => {
    if (runningWorkflowCount === 0) {
      setWorkflowSectionOpen(false);
    }
  }, [runningWorkflowCount]);
  useEffect(() => {
    if (runningAgentCount === 0) {
      setAgentSectionOpen(false);
    }
  }, [runningAgentCount]);
  // composer 徽标直达：唯一在跑的是一条可开
  // 详情页的 workflow run 时，徽标点击直接开它的 side tab，胶囊不动。判定吃胶囊的同一份模型；
  // 宿主没给 onOpenWorkflowRun（面板行同样不可点）时不直达。
  const soleRunningWorkflowRunTarget = useMemo(
    () => (onOpenWorkflowRun ? resolveSoleRunningWorkflowRunTarget(statusPanelModel) : null),
    [onOpenWorkflowRun, statusPanelModel],
  );
  const handleOpenRunningBackgroundWorks = useCallback(() => {
    if (runningBackgroundWorkCount === 0) return;
    if (soleRunningWorkflowRunTarget) {
      // 与面板行同一个 handler：不存在第二条打开路径。
      handleOpenWorkflowRunFromPanel(soleRunningWorkflowRunTarget);
      return;
    }
    // 产品规则：Composer 是全部实时活动的入口；分区拆开后一次点击仍要展开所有非空类型，
    // 但三个区块后续保持独立折叠状态，不能再共享一个 open 布尔值。
    setTerminalSectionOpen(runningTerminalCount > 0);
    setAgentSectionOpen(runningAgentCount > 0);
    setWorkflowSectionOpen(runningWorkflowCount > 0);
    handleSummaryPanelVariantChange("panel");
  }, [
    handleOpenWorkflowRunFromPanel,
    handleSummaryPanelVariantChange,
    runningAgentCount,
    runningBackgroundWorkCount,
    runningTerminalCount,
    runningWorkflowCount,
    soleRunningWorkflowRunTarget,
  ]);
  const statusPanelVariant = resolveConversationStatusPanelVariant({
    variantOverride: effectiveSummaryPanelVariantOverride,
  });
  // 若只有 status panel 内部知道自动展开态，而 timeline/composer 未同步调整布局，
  // 宽屏下就会出现面板覆盖内容。因此外层布局也必须使用同一展开状态。
  const shouldUseStatusPanelInlineLayout =
    !isDraft &&
    shouldUseConversationStatusPanelInlineLayout({
      hasContent: statusPanelModel.hasContent,
      variant: statusPanelVariant,
    });
  const statusPanelLayout = !shouldUseStatusPanelInlineLayout
    ? "none"
    : statusPanelVariant === "auto"
      ? "auto"
      : "inline";
  const controlLastError = snapshot?.control.lastError ?? null;
  const controlLastErrorKey = controlLastError
    ? createSessionErrorKey(snapshot?.sessionId ?? sessionId, controlLastError)
    : null;
  const projectedComposerError =
    controlLastError && controlLastErrorKey && !dismissedErrorKeys.includes(controlLastErrorKey)
      ? toComposerUiError(snapshot?.sessionId ?? sessionId, controlLastError)
      : null;
  // 官方 Server MCP 不可用（额度耗尽 / 无 Coding Plan）：事实来自 tool row 上的结构化标识，
  // 与模型额度是两条独立信息通道，这里只做投影。
  const mcpUnavailableNotice = useMemo(
    () => resolveMcpUnavailableNotice(snapshot?.rows.window),
    [snapshot?.rows.window],
  );
  const quotaBanner = useV4SessionQuotaBanner({
    sessionId: snapshot?.sessionId ?? sessionId,
    error: controlLastError,
    errorKey: controlLastErrorKey,
    phase: snapshot?.control.phase ?? null,
    providerId: snapshot?.config.provider ?? null,
    modelId: snapshot?.config.model ?? null,
    usageStatsService: baseWorkspaceServices.usageStatsService,
    mcpUnavailableNotice,
  });
  // ZAICODE：官方 GLM 触达配额/限流时，自动把下一次提交切到下一个可用模型（SAIRoute/SAIFREN），
  // 不停在 Upgrade 上。切换的判据是「当前 provider 仍是 GLM」。去重 ref 只避免同一次撞墙内
  // 重复弹 toast，一旦 provider 不再是 GLM（切换成功）就复位——这样 undo/重发把草稿恢复成
  // GLM 再撞墙时会重新切到 SAIFREN，而不是被一次性键钉死在 GLM 上（回归修复）。
  const zaicodeFallbackKeyRef = useRef<string | null>(null);
  const zaicodeQuotaFailureRef = useRef<{
    key: string;
    providerId: string | undefined;
    modelId: string | undefined;
  } | null>(null);
  useEffect(() => {
    const kind = composerQuotaFailureKind(
      controlLastError,
      quotaBanner.state.visible ? quotaBanner.state.kind : null,
    );
    if (!isZaicodeProductMode() || !kind) {
      zaicodeFallbackKeyRef.current = null;
      zaicodeQuotaFailureRef.current = null;
      return;
    }
    const key = `${sessionId ?? "draft"}:${kind}:${controlLastErrorKey ?? ""}`;
    // Attribute a failure once to the route that failed. Changing the draft or aligning a
    // retry must never turn the old GLM error into evidence that SAIFREN is exhausted.
    if (zaicodeQuotaFailureRef.current?.key !== key) {
      const providerId =
        controlLastError?.attribution?.providerId ??
        snapshot?.config.provider ??
        draftConfig.modelSelection?.providerId;
      const modelId =
        controlLastError?.attribution?.modelId ??
        snapshot?.config.model ??
        draftConfig.modelSelection?.modelId;
      zaicodeQuotaFailureRef.current = { key, providerId, modelId };
      const engines = readZaicodeEnginesState();
      noteComposerQuotaExhaustion({
        providerId,
        modelId,
        kind,
        now: Date.now(),
        failedAt: controlLastError?.at,
        failureId: key,
        // T-190: hold the route until the vendor's own reset, so the work resumes on the
        // provider's clock instead of on a local estimate that doubled to six hours.
        ...(providerId
          ? {
              resetAt: vendorResetAtForProvider({
                providerId,
                accounts: engines.accounts,
                limits: engines.limits,
                now: Date.now(),
              }),
            }
          : {}),
      });
    }
    const failedProvider = zaicodeQuotaFailureRef.current.providerId;
    const failedModel = zaicodeQuotaFailureRef.current.modelId;
    if (!failedProvider || !providerQuotaCircuit(failedProvider, failedModel, Date.now())) return;
    const level = draftConfig.modelSelection?.options?.reasoningLevel;
    const fallback = pickZaicodeFallbackModel(modelSelectionView, {
      providerId: failedProvider,
      modelId: failedModel,
    }, Date.now(), { requiresToolCall: true, requiresReasoning: !!level && !isThoughtLevelOff(level) });
    if (!fallback) return;
    if (zaicodeFallbackKeyRef.current === key) return;
    zaicodeFallbackKeyRef.current = key;
    logger.info("[zaicode] quota wall -> fallback model", {
      kind,
      failedProvider,
      failedModel,
      fallback,
    });
    handleDraftSelectModel(fallback.providerId, fallback.modelId);
    if (sessionId && !readOnly) {
      void dispatchConfigCas("switchModelConfig", {
        provider: fallback.providerId,
        model: fallback.modelId,
        thought: draftConfigRef.current.thought ?? "",
      }).catch((err) => {
        logger.warn("[zaicode] quota wall auto-switchModelConfig failed", { err });
      });
    }
    // 自动切换必须可见：否则用户只看到模型名悄悄变了。
    toast(
      intl.formatMessage(
        { id: "zaicode.fallback.switched" },
        {
          fromModel: draftConfig.modelSelection?.modelId ?? snapshot?.config.model ?? "GLM",
          toModel: fallback.modelId,
        },
      ),
    );
  }, [
    controlLastError,
    controlLastErrorKey,
    dispatchConfigCas,
    draftConfig.modelSelection?.modelId,
    draftConfig.modelSelection?.providerId,
    handleDraftSelectModel,
    intl,
    modelSelectionView,
    quotaBanner.state.kind,
    quotaBanner.state.visible,
    readOnly,
    sessionId,
    snapshot?.config.model,
    snapshot?.config.provider,
  ]);
  const composerError =
    draftModelReadinessError ??
    sendSubmissionError ??
    (quotaBanner.takesOverError ? null : projectedComposerError);
  // ZAICODE：回合报错（模型无内容、额度、断线……）后默认每 60 秒自动重试，最多 100 次，
  // 不让工作停住；关闭错误横幅即停止本次错误的自动重试。
  const zaicodeQuotaFallbackReady = Boolean(
    controlLastError &&
    composerQuotaFailureKind(
      controlLastError,
      quotaBanner.state.visible ? quotaBanner.state.kind : null,
    ) &&
    draftConfig.modelSelection?.providerId &&
    (draftConfig.modelSelection.providerId !==
      (controlLastError.attribution?.providerId ??
        zaicodeQuotaFailureRef.current?.providerId ??
        snapshot?.config.provider) ||
      draftConfig.modelSelection.modelId !==
        (controlLastError.attribution?.modelId ??
          zaicodeQuotaFailureRef.current?.modelId ??
          snapshot?.config.model)) &&
    !providerQuotaCircuit(
      draftConfig.modelSelection.providerId,
      draftConfig.modelSelection.modelId,
      Date.now(),
    ),
  );
  const zaicodeAutoRetry = useZaicodeAutoRetry({
    projectKey: workspaceKey,
    enabled: isZaicodeProductMode() && !readOnly && !selectionSideChat,
    quotaFallbackReady: zaicodeQuotaFallbackReady,
    sessionId,
    error: projectedComposerError ? controlLastError : null,
    errorKey: controlLastErrorKey,
    phase: snapshot?.control.phase ?? null,
    rows: snapshot?.rows.window ?? EMPTY_ZAICODE_RETRY_ROWS,
    retry: dispatchRetryTurn,
    edit: (target, text) => handleEdit(target, text),
  });
  // SRC-081: an error-paused queue resumes by itself under the same leash (Auto ON, backoff, cap,
  // never on a usage-limit wall) instead of waiting for a click on "Continue".
  // SRC-576 / T-760: the panel must know a resume is already armed, so the
  // contentless "response failed" banner neither shows nor asks for a click.
  const queueAutoResume = useZaicodeQueueAutoResume({
    enabled: isZaicodeProductMode() && !readOnly && !selectionSideChat,
    sessionId,
    projectKey: workspaceKey,
    queueItems: snapshot?.queue.items.length ?? 0,
    autoDrain: snapshot?.queue.autoDrain ?? true,
    pauseReason: snapshot?.queue.pauseReason ?? null,
    pauseOrigin: snapshot?.queue.pauseOrigin ?? null,
    pauseReasonCode: snapshot?.queue.pauseReasonCode ?? null,
    queueItemId: snapshot?.queue.items[0]?.queueItemId ?? null,
    originatingCommand: snapshot?.queue.items[0]?.kind ?? null,
    phase: snapshot?.control.phase ?? null,
    quotaWall: Boolean(
      controlLastError &&
      zaicodeRetryClassOf(controlLastError) === "quota" &&
      !zaicodeQuotaFallbackReady,
    ),
    resume: handleResumeQueue,
  });
  // T-301: queue scheduling and the session's own authority are two different
  // pauses. The queue banner only ever spoke about the first one, so a
  // SAIPEN-paused session showed a working "Continue" that changed nothing.
  const queueTurnActive =
    snapshot?.control.phase === "running" ||
    snapshot?.control.phase === "prewarming" ||
    snapshot?.control.canStop === true;
  const sendNowAvailability = queueTurnActive
    ? snapshot?.availability.sendQueuedNow
    : snapshot?.availability.sendQueuedWhenIdle ?? snapshot?.availability.sendQueuedNow;
  const sendNowBlockedReason =
    sendNowAvailability && !sendNowAvailability.allowed ? sendNowAvailability.reasonCode : null;
  const sessionPausedForQueue = queuePauseKinds({
    autoDrain: snapshot?.queue?.autoDrain ?? true,
    goalStatus: snapshot?.goal?.status ?? null,
    goalPauseOrigin: snapshot?.goal?.pauseOrigin ?? null,
  });
  useEffect(() => {
    setSendSubmissionError(null);
  }, [sessionId]);
  const handleDismissComposerError = useCallback(() => {
    if (draftModelReadinessError) {
      dismissDraftModelReadinessError();
      return;
    }
    if (sendSubmissionError) {
      setSendSubmissionError(null);
      return;
    }
    if (!controlLastErrorKey) return;
    // v4 control.lastError 是投影事实，单纯关闭 banner 不会改投影。
    // 这里只记录当前错误指纹，避免下一次 render 把同一条错误立刻重新顶回来；新错误 at/message 变化仍会显示。
    // SRC-070 (D): 关闭横幅必须同时停掉它背后的自动重试，否则唯一可见的
    // "Stop auto-retry" 会随横幅一起消失，而重试在看不见的地方继续跑。
    stopZaicodeAutoRetryForError(controlLastErrorKey);
    setDismissedErrorKeys((keys) =>
      keys.includes(controlLastErrorKey) ? keys : [...keys.slice(-19), controlLastErrorKey],
    );
  }, [
    controlLastErrorKey,
    dismissDraftModelReadinessError,
    draftModelReadinessError,
    sendSubmissionError,
  ]);
  const handleOpenModelSettings = useCallback(() => {
    setPendingSettingsSectionIntent("modelProvider");
    openSettingsTab();
  }, [openSettingsTab]);
  const handleOpenModelUpgrade = useCallback(() => {
    if (!codingPlanUpgradeDialog) return;
    const providerId =
      sharedSettings?.providerFamilyDomain === "bigmodel"
        ? BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan
        : BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan;
    codingPlanUpgradeDialog.openCodingPlanUpgrade({ providerId });
  }, [codingPlanUpgradeDialog, sharedSettings?.providerFamilyDomain]);
  const handleOpenQuotaUpgrade = useCallback(() => {
    const providerId = quotaBanner.upgradeProviderId;
    if (!providerId || !codingPlanUpgradeDialog) return;
    const eventText = intl.formatMessage({
      id: quotaBanner.upgradeActionLabelId,
    });
    // 横幅只建立漏斗上下文；coding_plan_upgrade_ck 仍由真实购买面板打开后统一上报。
    codingPlanUpgradeDialog.openCodingPlanUpgrade({
      providerId,
      funnelContext: createCodingPlanFunnelContext({
        providerId,
        upgradeSource: "session_quota_alert",
        eventRegion: "app.session",
        eventText,
        entryPlanState: resolveCodingPlanEntryPlanState({
          providerId,
          displayStatus: "purchased",
          planLevel: "start",
        }),
      }),
    });
  }, [
    codingPlanUpgradeDialog,
    intl,
    quotaBanner.upgradeActionLabelId,
    quotaBanner.upgradeProviderId,
  ]);

  const handleConfirmShareDisclosure = useCallback(async () => {
    if (!sessionId || !shareDraft || sharePublishing) return;
    const productTurnIds = getConversationShareSelectedProductTurnIds(
      useConversationShareSelectionStore.getState(),
      sessionId,
    );
    if (productTurnIds.length === 0 || !shareTitle.trim()) return;
    const attemptKey = JSON.stringify({
      title: shareTitle.trim(),
      accessMode: shareDraft.accessMode,
      productTurnIds,
      revision: snapshot?.revision ?? null,
      logEpoch: snapshot?.logEpoch ?? null,
    });
    const shareAttempt = ensureConversationShareAttempt(
      getConversationShareDockState(useConversationShareSelectionStore.getState(), sessionId)
        .attempt,
      attemptKey,
      sessionId,
      { randomUUID: () => globalThis.crypto?.randomUUID?.() },
    );
    const operationId = `share-operation-${globalThis.crypto?.randomUUID?.() ?? Date.now()}`;
    let activePhase = "collecting";
    let collectedWarnings: ConversationShareDisplayWarnings | null = null;
    const progressSubscription = conversationShareService.onDynamicPublishProgress(operationId)((
      progress,
    ) => {
      activePhase = progress.phase;
      updateShareDockState(sessionId, {
        progress: progress.phase === "complete" ? "checking" : progress.phase,
        completedArtifacts: progress.completedArtifacts,
        totalArtifacts: progress.totalArtifacts,
      });
      const warnings = sanitizeConversationShareWarnings(progress.warnings);
      if (warnings.length > 0) {
        collectedWarnings = {
          issues: warnings,
          issueCount: warnings.length,
          ...(progress.omittedWarningCount
            ? { omittedIssueCount: progress.omittedWarningCount }
            : {}),
        };
      }
    });
    updateShareDockState(sessionId, {
      attempt: shareAttempt,
      publishing: true,
      progress: "collecting",
      completedArtifacts: 0,
      totalArtifacts: 0,
      publishedShareUrl: null,
      error: null,
      warnings: null,
    });
    try {
      const share = await conversationShareService.publish(
        {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          sessionId,
          title: shareTitle.trim(),
          accessMode: shareDraft.accessMode,
          selection: { kind: "productTurns", productTurnIds },
          clientRequestId: shareAttempt.clientRequestId,
          disclosureAcceptedAt: shareAttempt.disclosureAcceptedAt,
          locale,
        },
        operationId,
      );
      const warnings = collectedWarnings as ConversationShareDisplayWarnings | null;
      updateShareDockState(sessionId, {
        publishedShareUrl: share.share_url,
        warnings,
      });
      // collectedWarnings 只在 progress 回调里赋值，TS 的控制流分析看不到跨闭包写入，
      // 会把它收窄成 null，这里显式还原真实类型。
      if (warnings) {
        toast(
          intl.formatMessage(
            { id: "conversationShare.publishSucceededWithSkips" },
            { count: warnings.issueCount },
          ),
        );
      } else {
        toast(intl.formatMessage({ id: "conversationShare.publishSucceeded" }));
      }
    } catch (error) {
      const details = getConversationShareErrorDetails(error);
      // 401 等传输错误通常没有服务端 issues，不能再降级成 collecting 阶段的通用文案。
      const resolvedMessageId = resolveConversationSharePublishErrorMessageId(error);
      const messageId =
        resolvedMessageId === "conversationShare.publishFailed" ? undefined : resolvedMessageId;
      updateShareDockState(sessionId, {
        error:
          details.issues && details.issues.length > 0
            ? {
                issues: details.issues,
                issueCount: details.issueCount ?? details.issues.length,
                omittedIssueCount: details.omittedIssueCount,
                requestId: details.requestId,
              }
            : {
                issues: [
                  {
                    code: resolveConversationShareFallbackIssueCode(details),
                    scope: "transport",
                    phase: activePhase as "collecting" | "uploading" | "checking" | "complete",
                  },
                ],
                issueCount: 1,
                requestId: details.requestId,
                messageId,
              },
      });
      logger.warn("[conversation-share] 会话发布失败", {
        sessionId,
        operationId,
        phase: activePhase,
        accessMode: shareDraft.accessMode,
        selectedProductTurnCount: productTurnIds.length,
        remoteWorkspace: Boolean(workspaceIdentity || remoteSessionId),
        errorName: details.name,
        kind: details.kind,
        ...(details.reasonCode === undefined ? {} : { reasonCode: details.reasonCode }),
        ...(details.diagnostics === undefined ? {} : { diagnostics: details.diagnostics }),
        ...(details.status === undefined ? {} : { status: details.status }),
        ...(details.code === undefined ? {} : { code: details.code }),
        ...(details.requestId === undefined ? {} : { requestId: details.requestId }),
      });
    } finally {
      progressSubscription.dispose();
      updateShareDockState(sessionId, { publishing: false });
    }
  }, [
    conversationShareService,
    intl,
    remoteSessionId,
    sessionId,
    shareDraft,
    sharePublishing,
    shareTitle,
    snapshot?.logEpoch,
    snapshot?.revision,
    updateShareDockState,
    workspaceIdentity,
    workspacePath,
  ]);

  const handleCopyPublishedShare = useCallback(() => {
    if (!publishedShareUrl || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(publishedShareUrl).then(
      () => toast(intl.formatMessage({ id: "conversationShare.copySucceeded" })),
      () => toast(intl.formatMessage({ id: "conversationShare.copyFailed" })),
    );
  }, [intl, publishedShareUrl]);

  const handleOpenPublishedShare = useCallback(() => {
    if (!publishedShareUrl || !onOpenBrowserUrl) return;
    // 服务端保存规范 /cn/share/ 路径；打开时再按当前界面语言切换落地页路径。
    onOpenBrowserUrl(localizeConversationShareUrl(publishedShareUrl, locale));
  }, [locale, onOpenBrowserUrl, publishedShareUrl]);

  const handleCopyShareRequestId = useCallback(() => {
    const requestId = shareError?.requestId;
    if (!requestId || !navigator.clipboard?.writeText) {
      toast(intl.formatMessage({ id: "conversationShare.copyFailed" }));
      return;
    }
    void navigator.clipboard.writeText(requestId).then(
      () => toast(intl.formatMessage({ id: "conversationShare.copySucceeded" })),
      () => toast(intl.formatMessage({ id: "conversationShare.copyFailed" })),
    );
  }, [intl, shareError?.requestId]);

  const handleShareCancel = useCallback(() => {
    if (sharePublishing || !sessionId) return;
    finishShare(sessionId);
  }, [finishShare, sessionId, sharePublishing]);

  const handleShareNext = useCallback(() => {
    if (sharePublishing || !sessionId) return;
    if (
      sharePreflight.status === "idle" ||
      sharePreflight.status === "checking" ||
      sharePreflight.status === "stale" ||
      ("blockingIssues" in sharePreflight && sharePreflight.blockingIssues.length > 0)
    ) {
      return;
    }
    // 预检 warning 已由选择 Dock 的状态入口展示；shareWarnings 只接收发布最终结果，
    // 避免把“分享已完成”文案提前带入尚未发布的确认阶段。
    updateShareDockState(sessionId, { error: null });
    goToShareConfiguration(sessionId);
  }, [goToShareConfiguration, sessionId, sharePreflight, sharePublishing, updateShareDockState]);

  const handleShareSelectAll = useCallback(() => {
    if (!sessionId) return;
    setAllShareRowsSelected(sessionId, true);
    updateShareDockState(sessionId, { disclosureAccepted: false, error: null });
  }, [sessionId, setAllShareRowsSelected, updateShareDockState]);

  const handleShareDeselectAll = useCallback(() => {
    if (!sessionId) return;
    setAllShareRowsSelected(sessionId, false);
    updateShareDockState(sessionId, { disclosureAccepted: false, error: null });
  }, [sessionId, setAllShareRowsSelected, updateShareDockState]);

  const handleDismissShareError = useCallback(() => {
    if (sessionId) updateShareDockState(sessionId, { error: null });
  }, [sessionId, updateShareDockState]);
  const handleDismissShareWarnings = useCallback(() => {
    if (sessionId) updateShareDockState(sessionId, { warnings: null });
  }, [sessionId, updateShareDockState]);

  const handleDeselectShareTurn = useCallback(
    (productTurnId: string) => {
      if (!sessionId || !productTurnId) return;
      // 按 product turn 身份整轮移除：service 的 issue 已带 productTurnId，
      // 不再用 turnOrdinal 索引 UI 的 per-query 列表（两套编号会错位）。
      deselectShareProductTurn(sessionId, productTurnId);
      updateShareDockState(sessionId, { disclosureAccepted: false, error: null });
    },
    [deselectShareProductTurn, sessionId, updateShareDockState],
  );

  const handleShareTitleChange = useCallback(
    (value: string) => {
      if (!sessionId) return;
      updateShareDockState(sessionId, {
        title: value,
        disclosureAccepted: false,
        publishedShareUrl: null,
        error: null,
        warnings: null,
      });
    },
    [sessionId, updateShareDockState],
  );

  const handleShareAccessModeChange = useCallback(
    (accessMode: ConversationShareAccessMode) => {
      if (!sessionId) return;
      setShareAccessMode(sessionId, accessMode);
      updateShareDockState(sessionId, {
        disclosureAccepted: false,
        publishedShareUrl: null,
        error: null,
        warnings: null,
      });
    },
    [sessionId, setShareAccessMode, updateShareDockState],
  );

  // 内联回调会让 memo 确认 Dock 每次重渲染；依赖当前 session，避免切换后写回旧会话。
  const handleShareDisclosureAcceptedChange = useCallback(
    (accepted: boolean) => {
      if (sessionId) {
        updateShareDockState(sessionId, { disclosureAccepted: accepted });
      }
    },
    [sessionId, updateShareDockState],
  );

  const handleShareBack = useCallback(() => {
    if (sharePublishing || publishedShareUrl || !sessionId) return;
    updateShareDockState(sessionId, { error: null });
    goToShareSelection(sessionId);
  }, [goToShareSelection, publishedShareUrl, sessionId, sharePublishing, updateShareDockState]);

  const handleShareConfirm = useCallback(() => {
    if (!shareDisclosureAccepted) return;
    void handleConfirmShareDisclosure();
  }, [handleConfirmShareDisclosure, shareDisclosureAccepted]);

  const handleShareSelectionToggle = useCallback(
    (rowId: number) => {
      if (sessionId) toggleShareRow(sessionId, rowId);
      if (sessionId) {
        updateShareDockState(sessionId, { disclosureAccepted: false, error: null });
      }
    },
    [sessionId, toggleShareRow, updateShareDockState],
  );

  const handleShareSelectionInspect = useCallback(
    (target: { unitIndex: number; rowId: number }) => {
      timelineScrollToQueryRef.current?.(target);
    },
    [],
  );

  const recoverableCommand = recoverableCommands[0] ?? null;
  const handleDismissPendingRecovery = useCallback(() => {
    if (!recoverableCommand) return;
    pendingCommandRegistry.dismissRecovery(
      recoverableCommand.sessionId,
      recoverableCommand.commandId,
    );
  }, [recoverableCommand]);
  const handleResendPendingCommand = useCallback(() => {
    if (!recoverableCommand) return;
    const replay = pendingCommandRegistry.consumeReplay({
      sessionId: recoverableCommand.sessionId,
      commandId: recoverableCommand.commandId,
    });
    if (!replay) return;
    void dispatchCommand(replay.type, replay.payload, replay.sessionId, replay.baseRevision)
      .then((ack) => {
        if (
          replay.type === "createSession" &&
          (ack.status === "accepted" || ack.status === "duplicate") &&
          ack.result?.type === "createSession"
        ) {
          const originWorkspace = replay.clientContext?.workspace;
          const originWorkspaceKey =
            originWorkspace?.workspaceIdentity?.trim() || originWorkspace?.workspacePath;
          if (originWorkspaceKey && originWorkspaceKey !== workspaceKey) {
            // 防御 stale UI/旧闭包直接触发跨 workspace replay；正常入口已在 hook 过滤。
            logger.error("[v4-pending-command] 拒绝跨 workspace 提交 createSession 恢复结果", {
              originWorkspaceKey,
              workspaceKey,
            });
            return;
          }
          handleDraftSessionCreated(
            ack.result.sessionId,
            replay.clientContext?.groupedDraftTask,
            replay.clientContext?.sessionCreateSource,
            replay.payload.firstInput ? ack.commandId : undefined,
          );
        }
      })
      .catch((error) => {
        // 新 command 已先写入 registry；本次 transport 失败仍可在下次连接继续对账。
        logger.warn("[v4-pending-command] 用户确认重发失败", error);
      });
  }, [dispatchCommand, handleDraftSessionCreated, recoverableCommand, workspaceKey]);

  // subagent 右侧 child tab 是观察视图；复用普通 SessionPane 时
  // 若仍创建 composer，会让用户误以为可以直接向 child session 继续输入。
  const composerNode = readOnly ? null : (
    <ConversationComposer
      key="conversation-composer"
      // Snapshot 仍服务用量、路由与运行态；工具栏的 mode/model 只读下方 Composer Draft。
      snapshot={snapshot}
      sessionId={sessionId}
      // 草稿 taskId 仍为 null，但 prewarm 已经拥有独立 AgentRuntime。
      // 只给 Skill catalog 下发 effective id，避免 UI 扫到 prewarm runtime 尚未加载的新 Skill。
      skillCatalogSessionId={effectiveSessionId}
      draftMode={isDraft}
      draftConfig={draftConfig}
      composerDraft={composerDraft}
      replaceComposerDraft={replaceComposerDraft}
      submissionBlock={composerSubmissionBlock}
      updateComposerContent={updateComposerContent}
      createSubmissionFromComposer={createSubmissionFromComposer}
      contextHeader={isDraft ? draftComposerHeader : undefined}
      centered={isDraft}
      blockingRequestId={blockingInteractionId}
      listenAddToChatEvents={focused}
      externalTextInsertRequest={focused && sessionId === null ? composerTextInsertRequest : null}
      onExternalTextInsertApplied={handleExternalTextInsertApplied}
      composerRestoreRequest={composerRestoreRequest}
      onComposerRestoreApplied={handleComposerRestoreApplied}
      autoFocusEnabled={focused}
      disabled={
        connecting ||
        // 订阅失效时输入需要当前权威状态：保留只读历史，但不再接受新输入。
        errored ||
        draftRuntimeRebuilding ||
        quotaBanner.state.blocksSubmit ||
        // T-851: typing while the recalled message leaves the queue would block its return.
        queueRecallActiveForCurrentComposer
      }
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId ?? undefined}
      modelSelectionView={modelSelectionView}
      modelSelectionState={modelSelectionRead.state}
      modelSelectionReload={modelSelectionRead.reload}
      attachmentSessionId={effectiveSessionId}
      attachmentPut={attachmentPut}
      onRuntimeRestart={onRuntimeRestart}
      onRuntimeLifecycle={onRuntimeLifecycle}
      provider={provider}
      telemetryDraftConfig={telemetryDraftConfig}
      telemetryVisible={telemetryVisible && conversationTelemetryForegroundEnabled}
      readPlanIdentitySnapshot={readPlanIdentitySnapshot}
      onSendText={handleSendText}
      onDraftStateChange={handleComposerDraftStateChange}
      onEmptyArrowUp={handleEmptyComposerArrowUp}
      onStop={handleStopFromButton}
      onSelectModel={handleSelectModel}
      onSelectThought={handleSelectThought}
      onSwitchMode={handleSwitchMode}
      onOpenRunningBackgroundWorks={
        sessionId && runningBackgroundWorkCount > 0 ? handleOpenRunningBackgroundWorks : undefined
      }
      backgroundWorkOpenTarget={soleRunningWorkflowRunTarget ? "workflow-run" : "panel"}
      // 父轮结束后 subagents.running 的目录投影可能短暂落后于仍为 running 的
      // backgroundWorks；Composer 若直接读目录会提前隐藏 Agent 入口。这里复用状态面板按
      // childSessionId 精确回退后的计数，让两个入口共享同一份运行态真值。
      runningSubagentCount={runningAgentCount}
      onRecoverCustomModelSelection={handleRecoverCustomModelSelection}
      onSendCompressionCommand={handleSendCompressionCommand}
      error={composerError}
      {...(isZaicodeProductMode() && composerError && composerError === projectedComposerError
        ? { zaicodeAutoRetry }
        : {})}
      onDismissError={handleDismissComposerError}
      onOpenModelSettings={handleOpenModelSettings}
      onOpenModelUpgrade={handleOpenModelUpgrade}
      onOpenCodeViewer={onOpenCodeViewer}
      suppressGoalCommands={selectionSideChat}
      appSlashCommands={appSlashCommands}
      onDropTargetControllerChange={handleDropTargetControllerChange}
    />
  );
  const pendingGuideProjection = snapshot ? projectPendingGuideQueue(snapshot.queue) : null;
  const conversationBottomDockContent = readOnly ? null : shareActive && sessionId ? (
    shareInSelectionStage ? (
      <ConversationShareSelectionDock
        selectedCount={selectedShareRowIds.size}
        totalCount={eligibleShareItems.length}
        pending={sharePublishing}
        preflight={sharePreflight}
        onCancel={handleShareCancel}
        onNext={handleShareNext}
        onSelectAll={handleShareSelectAll}
        onDeselectAll={handleShareDeselectAll}
        onDeselectTurn={handleDeselectShareTurn}
        onRetryPreflight={retrySharePreflight}
      />
    ) : publishedShareUrl ? (
      <ConversationShareSuccessDock
        title={shareTitle}
        warnings={shareWarnings}
        onOpen={handleOpenPublishedShare}
        onCopy={handleCopyPublishedShare}
        onDismiss={handleShareCancel}
      />
    ) : (
      <ConversationShareConfirmationDock
        selectedCount={selectedShareProductTurnIds.length}
        totalCount={eligibleShareProductTurnIds.length}
        title={shareTitle}
        accessMode={shareDraft?.accessMode ?? DEFAULT_CONVERSATION_SHARE_ACCESS_MODE}
        progressLabel={intl.formatMessage({
          id:
            shareProgress === "uploading"
              ? "conversationShare.progress.uploading"
              : shareProgress === "checking"
                ? "conversationShare.progress.checking"
                : "conversationShare.progress.collecting",
        })}
        progressPhase={shareProgress}
        completedArtifacts={shareCompletedArtifacts}
        totalArtifacts={shareTotalArtifacts}
        pending={sharePublishing}
        error={shareError}
        warnings={shareWarnings}
        onDismissError={handleDismissShareError}
        onDismissWarnings={handleDismissShareWarnings}
        onCopyRequestId={handleCopyShareRequestId}
        onDeselectTurn={handleDeselectShareTurn}
        onTitleChange={handleShareTitleChange}
        onAccessModeChange={handleShareAccessModeChange}
        disclosureAccepted={shareDisclosureAccepted}
        onDisclosureAcceptedChange={handleShareDisclosureAcceptedChange}
        onCancel={handleShareCancel}
        onBack={handleShareBack}
        onConfirm={handleShareConfirm}
      />
    )
  ) : (
    <>
      {quotaBanner.state.visible &&
      !quotaBanner.dismissed &&
      (!projectedComposerError || quotaBanner.takesOverError || quotaBanner.state.blocksSubmit) ? (
        <ConversationQuotaBanner
          state={quotaBanner.state}
          onShown={quotaBanner.markShown}
          upgradeActionLabelId={quotaBanner.upgradeActionLabelId}
          onUpgrade={
            !isZaicodeProductMode() && quotaBanner.upgradeProviderId && codingPlanUpgradeDialog
              ? handleOpenQuotaUpgrade
              : undefined
          }
          onDismiss={quotaBanner.dismiss}
        />
      ) : null}
      {recoverableCommand ? (
        <PendingCommandRecoveryBanner
          entry={recoverableCommand}
          onResend={
            recoverableCommand.replay.kind === "input" ? handleResendPendingCommand : undefined
          }
          onDismiss={handleDismissPendingRecovery}
        />
      ) : null}
      {sessionId && snapshot?.workspaceHookAdmission ? (
        <WorkspaceHookPendingBanner
          sessionId={sessionId}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          admission={snapshot.workspaceHookAdmission}
        />
      ) : null}
      {sessionId && queueLifecycleNotice ? (
        // T-750: compact inline lifecycle status. Expected queue races never
        // become popups; this line is the whole operator-visible surface.
        <div
          key={`queue-lifecycle-${queueLifecycleNotice.key}`}
          role="status"
          aria-live="polite"
          data-testid="v4-queue-lifecycle-notice"
          data-queue-lifecycle={queueLifecycleNotice.key}
          className="mx-4 mt-2 rounded border border-[var(--color-border)] bg-[var(--color-surface-hover)] px-2 py-1 text-ui-xs text-[var(--color-foreground-subtle)]"
        >
          {queueLifecycleNotice.message}
        </div>
      ) : null}
      {sessionId && snapshot ? (
        <ConversationQueuePanel
          key="conversation-queue"
          queue={pendingGuideProjection?.visibleQueue ?? snapshot.queue}
          onDeleteItem={handleDeleteQueueItem}
          onClearQueue={handleClearQueue}
          onEditItem={handleOpenQueueEdit}
          onSaveEditItem={handleSaveQueueEdit}
          onCancelEditItem={handleCancelQueueEdit}
          editingQueueItemId={
            queueEditTarget && queueEditTarget.sessionId === sessionId
              ? queueEditTarget.queueItemId
              : null
          }
          pendingEditQueueItemId={
            pendingQueueEdit && pendingQueueEdit.sessionId === sessionId
              ? pendingQueueEdit.queueItemId
              : null
          }
          onSendNow={handleSendQueuedNow}
          onPromoteToGuide={handlePromoteQueueItemToGuide}
          sendNowBlockedReason={sendNowBlockedReason}
          sessionPaused={sessionPausedForQueue.sessionPaused}
          sessionPausedKind={sessionPausedForQueue.sessionPausedKind}
          sendNowPendingQueueItemId={pendingSendNowQueueItemId}
          turnActive={queueTurnActive}
          onMoveItem={handleReorderQueueItem}
          onResume={handleManualResumeQueue}
          autoResumeScheduled={queueAutoResume.autoResumeScheduled}
        />
      ) : null}
      {/* v4 权限/问答等待态只是 runtime 的阻塞交互，必须和 composer
          共享 timeline bottom dock；渲染在 SessionPane 外层会脱离主列宽度并挤占下半屏。 */}
      {sessionId && snapshot ? (
        <V4InteractionDialogs
          key="conversation-interactions"
          sessionId={sessionId}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId ?? undefined}
          provider={provider}
          snapshot={snapshot}
        />
      ) : null}
      {isZaicodeProductMode() && composerNode && snapshot?.plan?.items.length ? (
        <ZaicodeTodoGauge items={snapshot.plan.items} sessionId={sessionId} />
      ) : null}
      {isZaicodeProductMode() && sessionId && snapshot?.config?.model
        ? (() => {
            const requested =
              liveHotSwitchState.requestedModel || draftConfig.model || snapshot.config.model;
            const isExecuting =
              snapshot.control.phase === "running" ||
              (snapshot.control.activeWorks?.length ?? 0) > 0;
            const currentRequest = isExecuting ? snapshot.config.model : "none";
            const nextEligible =
              liveHotSwitchState.status === "failed" ? snapshot.config.model : requested;
            const effectiveRuntime = snapshot.config.model;
            const isApplied =
              effectiveRuntime === requested &&
              liveHotSwitchState.status !== "failed" &&
              liveHotSwitchState.status !== "switching";
            // Compact hot-switch UX: identical values render nothing. Success is a
            // 2.5s toast at dispatch time (see handleSelectModel); no banner space
            // is reserved here. Only pending/deferred/failed need inline presence.
            // Full route detail lives in the model selector tooltip (title below).
            if (isApplied && !liveHotSwitchState.requestedModel) return null;
            const detailTitle = intl.formatMessage(
              { id: "zaicode.modelSwitch.detail" },
              {
                requested,
                current: currentRequest,
                next: nextEligible,
                effective: effectiveRuntime,
              },
            );
            if (liveHotSwitchState.status === "failed") {
              return (
                <div
                  data-zaicode-live-hotswitch="failed"
                  title={detailTitle}
                  className="mx-2 mb-1.5 px-2 py-1 text-ui-caption border border-destructive/50 bg-destructive/10 select-text"
                >
                  <span className="font-semibold text-destructive">
                    {intl.formatMessage({ id: "zaicode.modelSwitch.failed" })}{" "}
                  </span>
                  <span className="text-foreground">
                    {liveHotSwitchState.error ??
                      intl.formatMessage({ id: "zaicode.modelSwitch.rejected" })}
                    .{" "}
                  </span>
                  <span className="text-foreground-subtle">
                    {intl.formatMessage(
                      { id: "zaicode.modelSwitch.stillOn" },
                      { model: effectiveRuntime },
                    )}
                  </span>
                </div>
              );
            }
            if (liveHotSwitchState.status === "switching") {
              return (
                <div
                  data-zaicode-live-hotswitch="switching"
                  title={
                    isExecuting
                      ? `${detailTitle}\n${intl.formatMessage({ id: "zaicode.modelSwitch.deferredHint" }, { model: currentRequest })}`
                      : `${detailTitle}\n${intl.formatMessage({ id: "zaicode.modelSwitch.switchingHint" })}`
                  }
                  className="mx-2 mb-1.5 px-2 py-0.5 text-ui-caption text-foreground-subtle select-text"
                  aria-live="polite"
                >
                  <span className="motion-safe:animate-pulse" aria-hidden="true">
                    ●{" "}
                  </span>
                  {isExecuting ? (
                    <span>
                      {intl.formatMessage(
                        { id: "zaicode.modelSwitch.deferred" },
                        { model: requested, current: currentRequest },
                      )}
                    </span>
                  ) : (
                    <span>
                      {intl.formatMessage(
                        { id: "zaicode.modelSwitch.switching" },
                        { model: requested },
                      )}
                    </span>
                  )}
                </div>
              );
            }
            // Applied with an explicit request on record: transient confirmation is
            // the toast; a single subtle line remains until the next snapshot tick
            // clears requestedModel, then this renders null (no reserved space).
            if (liveHotSwitchState.status === "applied" && liveHotSwitchState.requestedModel) {
              return (
                <div
                  data-zaicode-live-hotswitch="applied"
                  title={detailTitle}
                  className="mx-2 mb-1 px-2 py-0.5 text-ui-caption text-foreground-subtle select-text"
                >
                  <span data-zaicode-hotswitch-applied>
                    {intl.formatMessage(
                      { id: "zaicode.modelSwitch.model" },
                      { model: effectiveRuntime },
                    )}
                  </span>
                  <span data-zaicode-hotswitch-requested className="hidden">
                    {requested}
                  </span>
                  <span data-zaicode-hotswitch-current className="hidden">
                    {currentRequest}
                  </span>
                  <span data-zaicode-hotswitch-next className="hidden">
                    {nextEligible}
                  </span>
                  <span data-zaicode-hotswitch-effective className="hidden">
                    {effectiveRuntime}
                  </span>
                </div>
              );
            }
            return null;
          })()
        : null}
      {isZaicodeProductMode() &&
      sessionId &&
      snapshot?.config?.model &&
      liveEffortSwitch.sessionId === sessionId
        ? (() => {
            // T-396: runtime truth, not the ACK. `APPLIED` needs the projection's
            // effective thought; a stale ACK never rewrites a newer request.
            const phase = zaicodeEffortSwitchPhase({
              requested: liveEffortSwitch.requested,
              unsupported: liveEffortSwitch.unsupported,
              acknowledged: liveEffortSwitch.acknowledged,
              error: liveEffortSwitch.error,
              effectiveThought: snapshot.config.thought,
            });
            if (!phase) return null;
            const executing =
              snapshot.control.phase === "running" ||
              (snapshot.control.activeWorks?.length ?? 0) > 0;
            const line = describeZaicodeEffortSwitchPhase(phase, {
              requested: liveEffortSwitch.requested ?? "",
              effectiveThought: snapshot.config.thought,
              executing,
              error: liveEffortSwitch.error,
            });
            return (
              <div
                data-zaicode-live-effort={phase.toLowerCase()}
                data-zaicode-live-effort-effective={snapshot.config.thought}
                aria-live="polite"
                className={
                  phase === "REJECTED"
                    ? "mx-2 mb-1.5 px-2 py-1 text-ui-caption border border-destructive/50 bg-destructive/10 select-text"
                    : "mx-2 mb-1 px-2 py-0.5 text-ui-caption text-foreground-subtle select-text"
                }
              >
                {line}
              </div>
            );
          })()
        : null}
      {composerNode}
      {/* 办公模式显示主动任务推荐；编程模式保留原有小型场景入口。ZAICODE 主屏不展示推荐 prompt。 */}
      {!isZaicodeProductMode() &&
      isDraft &&
      (!isOfficeMode || sharedSettings?.proactiveSuggestionsEnabled === true) ? (
        <ConversationDraftSuggestedPromptsContainer
          className={isOfficeMode ? "mt-4" : "mt-6"}
          proactive={isOfficeMode}
          onOpenAutomations={
            onOpenAutomationsMain
              ? (automationTab) => onOpenAutomationsMain(undefined, automationTab)
              : undefined
          }
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId ?? undefined}
          isDesktop={isDesktop}
        />
      ) : null}
    </>
  );
  // 进入/退出分享时 chat dock 与分享 dock 高度不同；共享同一个 grid 单元做上下位移淡入淡出，
  // 避免父高度突变导致的硬跳。prefers-reduced-motion 由 transition 组件内部降级为立即切换。
  const conversationBottomDock = conversationBottomDockContent ? (
    <ConversationBottomDockTransition mode={shareActive && sessionId ? "confirmation" : "chat"}>
      {conversationBottomDockContent}
    </ConversationBottomDockTransition>
  ) : null;

  return (
    <div
      data-testid={testId(TID_V4_SESSION_PANE, paneId)}
      data-session-id={sessionId ?? "draft"}
      data-initial-draft-provider={initialDraftConfigForDiagnostics?.provider ?? ""}
      data-initial-draft-model={initialDraftConfigForDiagnostics?.model ?? ""}
      data-projection-seq={snapshot?.seq ?? ""}
      data-running-subagent-ids={subagents.running.map((item) => item.childSessionId).join(",")}
      data-running-subagent-work-ids={(snapshot?.backgroundWorks ?? [])
        .filter((work) => work.kind === "subagent" && work.status === "running")
        .map((work) => work.childSessionId ?? work.workId)
        .join(",")}
      data-v4-conversation-drop-target="true"
      onDragOver={effectiveDropTargetController?.onDragOver}
      onDragLeave={effectiveDropTargetController?.onDragLeave}
      onDrop={effectiveDropTargetController?.onDrop}
      className="relative flex h-full min-h-0 flex-col"
    >
      {isZaicodeProductMode() && isDraft && focused && !readOnly && !selectionSideChat ? (
        <SaiasuiHost key={`${workspaceIdentity ?? workspacePath}:${paneId}`} />
      ) : null}
      {effectiveDropTargetController?.active ? (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-accent/55 backdrop-blur-sm">
          <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
            <Hand className="size-4 text-foreground" />
            <span>
              {intl.formatMessage({
                id:
                  effectiveDropTargetController.kind === "workspace"
                    ? "chat.composer.workspaceFileDragHint"
                    : "chat.attachments.dragHint",
              })}
            </span>
          </div>
        </div>
      ) : null}
      {isZaicodeProductMode() ? (
        <ZaicodeWhereAmI
          workspacePath={workspacePath}
          sessionTitle={snapshot?.meta.title ?? null}
        />
      ) : null}
      <ConversationHeader
        title={snapshot?.meta.title ?? ""}
        onSplitRight={onSplitRight}
        onSplitDown={onSplitDown}
        onClosePane={onClosePane}
        workspaceBadge={workspaceBadge}
      />

      <div
        ref={conversationLayoutContainerRef}
        className="@container/conversation relative flex min-h-0 flex-1 flex-col"
      >
        <ConversationShareSelectionScrim
          visible={shareSelectionPanelVisible}
          interactive
          onBackdropClick={dismissShareSelectionPanel}
        />
        <ConversationShareSelectionPanel
          visible={shareSelectionPanelVisible}
          items={shareItems}
          selectedRowIds={selectedShareRowIds}
          onToggle={handleShareSelectionToggle}
          onInspect={handleShareSelectionInspect}
        />
        {shareActive && shareInSelectionStage && shareDraft?.view === "timeline" && sessionId ? (
          <ConversationShareSelectionReopenTab onOpen={() => showShareSelectionPanel(sessionId)} />
        ) : null}
        {!isDraft ? (
          <ConversationStatusPanel
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            gitSummary={gitSummary}
            gitDirtyFileCount={gitDirtyFileCount}
            gitWorktreeReviewSourceId={gitWorktreeReviewSourceId}
            gitWorktreeChangeSummary={gitWorktreeChangeSummary}
            activeTaskChangeSummary={activeTaskChangeSummary}
            goal={selectionSideChat ? null : (snapshot?.goal ?? null)}
            sessionPlans={state.sessionPlans}
            plan={snapshot?.plan ?? null}
            backgroundWorks={snapshot?.backgroundWorks ?? []}
            runningSubagents={subagents.running}
            workflowRuns={snapshot?.workflowRuns?.runs ?? []}
            endedSubagentCount={subagents.endedTotal}
            rootSessionId={rootSessionId ?? sessionId ?? undefined}
            parentSessionId={sessionId ?? undefined}
            layoutMode={statusPanelLayout}
            summaryPanelVariantOverride={effectiveSummaryPanelVariantOverride}
            onVariantChange={handleSummaryPanelVariantChange}
            terminalSectionOpen={terminalSectionOpen}
            onTerminalSectionOpenChange={setTerminalSectionOpen}
            agentSectionOpen={agentSectionOpen}
            onAgentSectionOpenChange={setAgentSectionOpen}
            workflowSectionOpen={workflowSectionOpen}
            onWorkflowSectionOpenChange={setWorkflowSectionOpen}
            onRefreshGit={onRefreshGit}
            onOpenGitReview={onOpenGitReview}
            onPauseGoal={
              !readOnly && !selectionSideChat && snapshot?.availability.pauseGoal.allowed
                ? handlePauseGoal
                : undefined
            }
            onResumeGoal={
              !readOnly && !selectionSideChat && snapshot?.availability.resumeGoal.allowed
                ? handleResumeGoal
                : undefined
            }
            onOpenPlanDetail={onOpenPlanDetail ? handleOpenPlanDetail : undefined}
            onOpenBackgroundBash={
              onOpenBackgroundBash && sessionId
                ? (work) =>
                    onOpenBackgroundBash({
                      workspacePath,
                      workspaceIdentity: workspaceIdentity ?? undefined,
                      remoteSessionId: remoteSessionId ?? undefined,
                      rootSessionId: rootSessionId ?? sessionId,
                      sessionId,
                      workId: work.workId,
                      title: work.title,
                    })
                : undefined
            }
            onCancelBackgroundWork={readOnly ? undefined : handleCancelBackgroundWork}
            onOpenSubagentSession={onOpenSubagentSession ? handleOpenSubagentSession : undefined}
            onOpenSubagentDirectory={
              onOpenSubagentDirectory ? handleOpenSubagentDirectory : undefined
            }
            onOpenWorkflowRun={
              onOpenWorkflowRun && sessionId ? handleOpenWorkflowRunFromPanel : undefined
            }
            endedWorkflowRunCount={endedWorkflowRunCount}
            onOpenWorkflowRunDirectory={
              onOpenWorkflowRunDirectory ? handleOpenWorkflowRunDirectoryFromPanel : undefined
            }
          />
        ) : null}

        {readOnly && controlLastError ? (
          <div
            role="alert"
            data-testid="v4-subagent-readonly-error"
            className="mx-4 mt-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-hover)] px-3 py-2 text-ui-base text-[var(--color-danger)]"
          >
            {controlLastError.message}
          </div>
        ) : null}

        {autoFreshChatEligible ? (
          // T-748 / MODE2-37 §3: confirmed absence is not an operator decision to
          // make. A fresh chat opens automatically in the same project; this
          // compact status is the only thing the old record shows while it does.
          <div
            role="status"
            aria-live="polite"
            data-testid="v4-session-auto-fresh-chat"
            className="flex min-h-full w-full flex-col items-center justify-center gap-2 p-4 text-ui-base text-[var(--color-foreground-subtle)]"
          >
            <Spinner className="size-4" />
            <p className="max-w-md text-center">
              {intl.formatMessage({
                id: "chat.error.sessionNotFoundOpeningFreshChat",
                defaultMessage:
                  "This session's history is unavailable on this Host. Opening a fresh chat in the same project — the original record, its diagnostics and surviving metadata are preserved.",
              })}
            </p>
          </div>
        ) : sessionId !== null && subscriptionBodySurface === "fault-panel" ? (
          <SessionSubscriptionErrorPanel
            error={state.lastError ?? intl.formatMessage({ id: "chat.error.connectionLost" })}
            sessionId={sessionId}
            workspacePath={workspacePath}
            onReconnect={handleRetrySubscribe}
            onStartFreshSession={onSessionDeleted}
            diagnostics={subscriptionDiagnostics}
            survivingMetadata={survivingSessionMetadata}
          />
        ) : (
          <>
            {sessionId !== null && subscriptionBodySurface === "fault-banner" ? (
              <SessionSubscriptionErrorPanel
                variant="banner"
                error={state.lastError ?? intl.formatMessage({ id: "chat.error.connectionLost" })}
                sessionId={sessionId}
                workspacePath={workspacePath}
                onReconnect={handleRetrySubscribe}
                onStartFreshSession={onSessionDeleted}
                diagnostics={subscriptionDiagnostics}
              />
            ) : null}
            <SessionPluginReferenceIconBoundary
              enabled={pluginReferenceIconsEnabled}
              remoteSessionId={remoteSessionId}
              sessionId={sessionId}
              workspaceIdentity={workspaceIdentity}
              workspacePath={workspacePath}
            >
              <ConversationTimeline
                sessionCopyAction={sessionCopyAction}
                scrollToBottomActionRef={timelineScrollToBottomRef}
                scrollToQueryActionRef={timelineScrollToQueryRef}
                selectionPanelLayoutContainerRef={conversationLayoutContainerRef}
                rows={timelineSnapshot?.rows.window ?? EMPTY_CONVERSATION_ROWS}
                pendingGuides={
                  timelineSnapshot
                    ? (pendingGuideProjection?.pendingGuides ?? EMPTY_PENDING_GUIDES)
                    : EMPTY_PENDING_GUIDES
                }
                pendingGuideEditItemId={
                  queueEditTarget && queueEditTarget.sessionId === sessionId
                    ? queueEditTarget.queueItemId
                    : null
                }
                onPendingGuideEdit={handleOpenQueueEdit}
                onPendingGuideSaveEdit={handleSaveQueueEdit}
                onPendingGuideCancelEdit={() => handleCancelQueueEdit()}
                onPendingGuideCancel={handleDeleteQueueItem}
                onPendingGuideReturnToQueue={handleReturnQueueItemToQueue}
                apiRetry={timelineSnapshot?.control.apiRetry ?? null}
                totalCount={timelineSnapshot?.rows.totalCount ?? 0}
                sessionKey={sessionId ?? "draft"}
                scrollMemoryKey={timelineScrollMemoryKey}
                rowContext={rowContext}
                onFork={forkActionsEnabled ? handleFork : undefined}
                onRetry={retryActionsEnabled ? handleRetry : undefined}
                onEdit={editActionsEnabled ? handleEdit : undefined}
                canLoadOlder={timelineSnapshot ? hasOlderRows(timelineSnapshot) : false}
                loadingOlder={timelineSnapshot ? state.loadingOlder : false}
                onLoadOlder={handleLoadOlder}
                onReturnToLatest={handleReturnToLatest}
                onLoadAllOlder={handleLoadAllOlder}
                turnNavigatorDirectoryRevision={state.turnNavigatorDirectoryRevision}
                bottomDock={conversationBottomDock}
                hideTurnNavigator={shareActive && shareInSelectionStage}
                backgroundScrollLocked={resolveConversationShareBackgroundScrollLocked({
                  partialShareActive: shareActive,
                  stage: shareDraft?.stage ?? "selection",
                  view: shareDraft?.view,
                })}
                headerSlot={
                  <>
                    {isZaicodeProductMode() && sessionId && timelineSnapshot && !importedShare ? (
                      <ConversationTimingBreakdown
                        key={timelineScrollMemoryKey}
                        running={timelineSnapshot.control.phase === "running"}
                        service={zcodeSessionService}
                        target={{
                          workspacePath,
                          workspaceIdentity,
                          sessionId,
                          remoteSessionId: remoteSessionId ?? undefined,
                        }}
                      />
                    ) : null}
                    {
                      // unsupportedRowCount 也要开这个门：整份副本的行都被本 build 跳过时
                      // rows 为空，但只读块必须留下来显示「需要更新 ZCode」，不能整块消失。
                      importedShare &&
                      (importedShare.rows.length > 0 || importedShare.unsupportedRowCount > 0) ? (
                        <ConversationShareImportNotice
                          rows={importedShare.rows}
                          unsupportedRowCount={importedShare.unsupportedRowCount}
                          artifactNames={importedShareArtifactNames}
                          artifactWorkspaceRelativePaths={
                            importedShareArtifactWorkspaceRelativePaths
                          }
                          workspacePath={workspacePath}
                          {...(workspaceIdentity ? { workspaceIdentity } : {})}
                          {...(remoteSessionId
                            ? { workspaceRemoteSessionId: remoteSessionId }
                            : {})}
                          locale={locale}
                          theme={theme}
                          codePreviewSettings={codePreviewSettings}
                          onOpenShareUrl={onOpenBrowserUrl ? handleOpenImportedShareUrl : undefined}
                          onOpenFileLink={onOpenFileLink}
                          onOpenCodeViewer={onOpenCodeViewer}
                        />
                      ) : null
                    }
                  </>
                }
                emptyState={
                  isDraft ? (
                    <div data-testid={TID_CHAT_EMPTY} className="w-full">
                      <ConversationDraftEmptyState
                        workspacePath={workspacePath}
                        workspaceIdentity={workspaceIdentity}
                        paneId={paneId}
                      />
                    </div>
                  ) : !timelineSnapshot ? (
                    // 有 snapshot 但零行 = 真实空会话（投影已验证），仍留空白；
                    // 一份投影都没有才是「加载中」，必须说出来。
                    <SessionConversationLoadingPanel
                      stage={conversationOpenStage}
                      startedAt={lease?.startedAt}
                      onReconnect={handleRetrySubscribe}
                      diagnostics={subscriptionDiagnostics}
                    />
                  ) : null
                }
                centerEmptyStateWithDock={isDraft}
                summaryPanelLayout={statusPanelLayout}
                conversationFindQuery={!isDraft && focused ? conversationFindQuery : ""}
                conversationFindActiveIndex={!isDraft && focused ? conversationFindActiveIndex : -1}
                conversationFindNavigationRequestId={
                  !isDraft && focused ? conversationFindNavigationRequestId : 0
                }
                onConversationFindMatchStateChange={
                  !isDraft && focused ? onConversationFindMatchStateChange : undefined
                }
                searchResultHighlightRequest={isDraft ? null : searchResultHighlightRequest}
                onSearchResultHighlightDone={onSearchResultHighlightDone}
                sessionPhase={isDraft ? undefined : snapshot?.control.phase}
                shareSelection={
                  shareActive &&
                  shareInSelectionStage &&
                  shareDraft?.view === "timeline" &&
                  sessionId
                    ? {
                        eligibleRowIds: eligibleShareRowIds,
                        selectedRowIds: selectedShareRowIds,
                        onToggle: handleShareSelectionToggle,
                      }
                    : undefined
                }
                selectionActions={
                  !isDraft && sessionId && !readOnly && !selectionSideChat
                    ? {
                        enabled: resolveConversationSelectionTooltipEnabled({
                          selectionActionsEnabled: focused && !blockingInteractionId,
                          partialShareActive: shareActive,
                        }),
                        sideActionDisabled: selectionSideActionBlocked,
                        onAddToCurrentTask: handleAddSelectionToCurrentTask,
                        onAskInSideChat: handleOpenSelectionSideConversation,
                      }
                    : undefined
                }
              />
            </SessionPluginReferenceIconBoundary>
          </>
        )}
      </div>
    </div>
  );
}
