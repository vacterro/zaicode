/* eslint-disable max-lines -- workspace 行同时承载折叠、远端状态和快捷操作，先保持同文件收口。 */
import { ZaicodeProjectResourceIndicator } from "@/zaicode/ZaicodeProjectResourceIndicator.js";
import {
  ZAICODE_SAIPEN_CONTINUE_COMMAND,
  useZaicodePendingCommand,
  useZaicodeSaipen,
} from "@/zaicode/zaicodeSaipen.js";
import { saipenBoardShares } from "@/zaicode/zaicodeSaipenModel.js";
import {
  pushZaicodeArchiveBatch,
  registerZaicodeArchiveAll,
  registerZaicodeArchiveSome,
  useZaicodeArchiveUndo,
  type ZaicodeArchiveBatch,
} from "@/zaicode/zaicodeArchiveUndo.js";
import { ZaicodeWorkingIcon } from "@/zaicode/ZaicodeWorkingIcon.js";
import { useZaicodePresenceProject, zaicodePresenceIndicator, zaicodePresenceOverridesWorking, type ZaicodePresence } from "@/zaicode/zaicodeConnectionPresence.js";
import { ZaicodeTestsIndicator } from "@/zaicode/ZaicodeTestsIndicator.js";
import { ZaicodeProjectMainGlyph } from "@/zaicode/ZaicodeProjectMainGlyph.js";
import { ZaicodeTodoMiniGauge } from "@/v4/ZaicodeTodoGauge.js";
import type { ZaicodeTodoItem } from "@/zaicode/zaicodeTodoProgress.js";
import { useZaicodeLiveRunIds } from "@/zaicode/zaicodeLiveRuns.js";
import { withZaicodeHighlight } from "@/zaicode/zaicodeHighlights.js";
import { useZaicodeModelHighlight as useZaicodeHighlight } from "@/zaicode/useZaicodeModelHighlight.js";
import { useZaicodeMainSessionId, useZaicodeMainSessions } from "@/zaicode/zaicodeMainSession.js";
import { decideZaicodeMainToggle, decideZaicodeProjectClick } from "@/zaicode/zaicodeProjectClick.js";
import { zaicodeProjectDoneMark } from "@/zaicode/zaicodeProjectDone.js";
import { zaicodeSessionIsEmptyChat } from "@/zaicode/zaicodeSessionState.js";
import { ZaicodeProjectDoneBadge } from "@/zaicode/ZaicodeProjectDoneBadge.js";
import { ZaicodeDriftProjectTotals } from "@/zaicode/ZaicodeDriftMarker.js";
import { useDriftCaptureStore } from "@/zaicode/zaicodeDriftCaptureStore.js";
import { openZaicodeWorkspaceView } from "@/zaicode/zaicodeActions.js";
import { useZaicodeWorkspaceTab } from "@/zaicode/zaicodeScheduler.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import {
  useZaicodeProjectRuntime,
  type ZaicodeProjectRuntimeView,
} from "@/zaicode/zaicodeProjectRuntime.js";
import {
  getTaskListAttention,
  getTaskListRowActivity,
} from "@/v4/taskListRowActivity.js";

// sessions-index arrived without TodoWrite: a stable empty array keeps the mirror effect quiet.
const EMPTY_MAIN_TODO_ITEMS: readonly ZaicodeTodoItem[] = [];

/** Project labels share one adjustable colour strip width. Progress remains in the tooltip. */
function buildReadinessTint(runtime: ZaicodeProjectRuntimeView) {
  const color = runtime.color;
  const title = `${runtime.verdict.label}: ${runtime.verdict.reason}`;
  if (!color) return { style: undefined, title };
  return {
    title,
    style: {
      "--zaicode-list-label-color": `color-mix(in srgb, ${color} 16%, var(--color-background))`,
      color: `color-mix(in srgb, ${color} 35%, var(--color-foreground-subtle))`,
    } as CSSProperties,
  };
}
import { isZaicodeProductMode } from "@zcode/shared";
import {
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ChevronRight, FolderInput, Pin } from "lucide-react";
import { ZaicodeProjectMoveMenu, ZaicodeProjectPinButton } from "@/zaicode/ZaicodeProjectFolderParts.js";
import {
  folderOfProject,
  isPinned as isProjectPinned,
  resolveProjectId,
  useZaicodeProjectFolders,
} from "@/zaicode/zaicodeProjectFolders.js";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import {
  Archive,
  CheckIcon,
  CircleAlert,
  Clock,
  Cloud,
  CopyIcon,
  Ellipsis,
  Folder,
  FolderOpen,
  House,
  InfoIcon,
  ListChecks,
  ListTree,
  LoaderCircle,
  RefreshCwIcon,
  MessageCirclePlus,
  Play,
  Power,
  XIcon,
} from "lucide-react";
import type { useSortable } from "@dnd-kit/sortable";
import { BorderBeam } from "border-beam";
import { STATUS_DOT } from "@/components/workflow-graph/run-status-presentation.js";
import { Button, buttonVariants } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import {
  ZAICODE_FRESHNESS_COLORS,
  ZAICODE_SLOT_GROUPS,
  slotGroupOf,
  useZaicodeSidebarPrefs,
  zaicodeCtrlClickTarget,
  zaicodeFreshnessBucket,
  zaicodeProjectTitleFontFamily,
  type ZaicodeSlotGroup,
} from "@/zaicode/zaicodeSidebarPrefs.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { zaicodeActiveText } from "@/i18n/activeText.js";
import {
  buildWorkspaceSessionKey,
  formatRemoteWorkspaceDisplayLabel,
} from "@/lib/remoteWorkspaceHistory.js";
import { TaskList } from "@/TaskList.js";
import { recordSessionClick } from "@/lib/sessionOpenArmsTelemetry.js";
import { adaptivePrefetchCoordinator } from "@/v4/adaptivePrefetchCoordinator.js";
import { useOptionalV4Conversation } from "@/v4/V4ConversationContext.js";
import { selectWorkspaceZCodeState, useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { RemoteConnectionLogEntry } from "@/hooks/useRemoteConnectionLogs.js";
import { ReconnectingRemoteWorkspaceLogTooltip } from "@/WorkspaceSidebar/ReconnectingRemoteWorkspaceLogTooltip.js";
import { cn } from "@/components/lib/utils.js";
import {
  TID_WORKSPACE_CLOSE,
  TID_WORKSPACE_FILE_TREE_BUTTON,
  TID_WORKSPACE_ITEM,
  testId,
} from "@zcode/shared";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { ZAICODE_WAITING_COLOR, formatZaicodeDuration } from "@zcode/shared";
import { zaicodeRunClock } from "@/zaicode/zaicodeRunClock.js";
import { zaicodeSessionBackgroundActive, zaicodeSessionBackgroundStale, zaicodeSessionForegroundActive, zaicodeSessionLastHeard, zaicodeSessionStalled, zaicodeSessionWorking } from "@/zaicode/zaicodeStall.js";
import { useZaicodeGatedNow } from "@/zaicode/zaicodeNowGate.js";
import { useBaseWorkspaceServices, useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  applyTaskQueryCacheMutation,
  invalidateTaskQueryCacheByScopes,
} from "@/store/taskQueryCacheStore.js";
import { useRemotePinnedTaskStore } from "@/store/remotePinnedTaskStore.js";
import { useRemoteTimelineTaskStore } from "@/store/remoteTimelineTaskStore.js";
import { logger } from "@/logger.js";
import {
  RemoteSyncDialogs,
  RemoteSyncMenuItems,
  shouldShowRemoteSyncActions,
} from "@/settings/RemoteSyncActions.js";
import { invalidateDeferredDraftSessionForSkillChange } from "@/lib/zcodeDraftSkillInvalidation.js";
import { refreshSharedSkillStoreForWorkspace } from "@/lib/skillStoreRefresh.js";
import { refreshWorkspacePluginCapabilitiesAfterRemoteSync } from "@/lib/remotePluginSyncRefresh.js";
import { useMcpStore } from "@/store/mcpStore.js";
import { TaskRowActionButton } from "@/workspace-grouped-tasks/task-row-action-button.js";
import { releaseWorkspaceRuntimeAfterProjectRemoval } from "@/lib/workspaceRuntimeRelease.js";
import { scanWindowsReservedDeviceNameFiles } from "@/lib/workspaceRemovalSafety.js";
import { toast } from "@/components/ui/toast.js";
import {
  ZaicodeProjectEngineMenuItems,
  ZaicodeProjectWorkerChips,
} from "@/zaicode/ZaicodeProjectEngines.js";
import { ZaicodeSaipenSwitchMenuItems } from "@/zaicode/ZaicodeSaipenSwitchMenu.js";
import {
  toggleZaicodeProjectDisabled,
  useZaicodeProjectDisabled,
} from "@/zaicode/zaicodeProjectSwitch.js";
import { playZaicodeSound } from "@/zaicode/zaicodeSoundBus.js";
import {
  decideZaicodeProjectStart,
  decideZaicodeSessionContinue,
  describeZaicodeContinueCommand,
  registerZaicodeProjectContinue,
  zaicodeSessionBriefOf,
} from "@/zaicode/zaicodeContinue.js";
import { createZaicodeContinueHandle } from "@/zaicode/zaicodeContinueHost.js";
import { setZaicodeSidebarPasteHover } from "@/zaicode/zaicodeSidebarPaste.js";
import { ZaicodeAuditProgressChip } from "@/zaicode/ZaicodeAuditProgressChip.js";
import { useZaicodeAuditStore, zaicodeAuditProgressFor } from "@/zaicode/zaicodeAuditStore.js";
import {
  useZaicodeDirectorAutopilotIds,
  useZaicodeDirectorWatching,
} from "@/zaicode/useZaicodeDirectorWatching.js";

export type SortableBindings = Pick<ReturnType<typeof useSortable>, "attributes" | "listeners">;

// workspace 行在流式工具事件期间会因父级刷新而重渲染；
// TaskList 如果每次收到新的空数组，会把等价数据误判成变化并连带刷新任务行。
const EMPTY_PINNED_TASKS: ZCodeTaskMeta[] = [];

function isHomeWorkspacePath(path: string): boolean {
  const normalizedPath = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)$/.test(normalizedPath);
}

/**
 * T-298: the project-row zone is fixed-width and the project name is the
 * highest-priority text in the row. An exceptional presence (Retries stopped,
 * reconnecting, ...) therefore draws its compact glyph plus at most a very
 * short readout here; the full label and detail stay on the row's title and on
 * this element's accessible name, so nothing about the state is lost.
 */
function ZaicodeRowPresenceIndicator({ presence }: { presence: ZaicodePresence }) {
  const indicator = zaicodePresenceIndicator(presence);
  const glyph =
    indicator.glyph === "refresh" ? (
      <RefreshCwIcon className="size-3" aria-hidden="true" />
    ) : indicator.glyph === "cloud" ? (
      <Cloud className="size-3" aria-hidden="true" />
    ) : indicator.glyph === "halt" ? (
      <Power className="size-3" aria-hidden="true" />
    ) : indicator.glyph === "clock" ? (
      <Clock className="size-3" aria-hidden="true" />
    ) : indicator.glyph === "alert" ? (
      <CircleAlert className="size-3" aria-hidden="true" />
    ) : null;
  if (!glyph) return null;
  return (
    <span
      role="img"
      aria-label={presence.label ?? zaicodeActiveText("zaicode.projectRow.connectionState")}
      className="flex items-center gap-0.5"
      data-zaicode-presence-indicator={presence.kind}
    >
      {glyph}
      {indicator.short ? <span className="text-[10px] leading-3">{indicator.short}</span> : null}
    </span>
  );
}

type SshRemoteTarget = Extract<NonNullable<WorkspaceTabState["remoteTarget"]>, { kind: "ssh" }>;

interface SshWorkspaceTooltipDetails {
  alias: string | null;
  hostLabel: string;
  workspacePath: string;
}

function formatSshRemoteHostLabel(target: SshRemoteTarget): string {
  const username = target.username.trim();
  const host = target.host.trim();
  const port = target.port ?? 22;
  return `${username}@${host}:${port}`;
}

function getSshWorkspaceTooltipDetails(tab: WorkspaceTabState): SshWorkspaceTooltipDetails | null {
  if (tab.remoteTarget?.kind !== "ssh") {
    return null;
  }

  return {
    alias: tab.remoteTarget.sshConfigAlias?.trim() || null,
    hostLabel: formatSshRemoteHostLabel(tab.remoteTarget),
    workspacePath: tab.workspacePath,
  };
}

// Decision note (T-405): floating the workspace row while dragging was considered
// via `sticky top-0 z-10`, but it conflicts with the sortable container's own
// positioning and was never wired. The row already signals dragging through
// `bg-selected shadow-xl`; no sticky/floating behaviour is implemented. Revisit
// only if a concrete drag-affordance defect is reported.
/** T-798: a decision names its reason in the window's language; the raw text is the fallback. */
const whyText = (decision: {
  why: string;
  whyId?: string;
  whyValues?: Record<string, string | number>;
}): string =>
  decision.whyId ? zaicodeActiveText(decision.whyId, decision.whyValues) : decision.why;

export const WorkspaceSidebarItem = memo(function WorkspaceSidebarItem({
  tab,
  activateTab,
  isActiveWorkspace,
  isExpanded,
  closeTab,
  toggleWorkspaceExpanded,
  onSelectTask,
  onStartDraftInWorkspace,
  taskItems,
  taskListLoading,
  taskListHasMore,
  taskListHasUnread = false,
  taskListLiveWorkflowCount = 0,
  onShowMoreTasks,
  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey,
  onReconnectRemoteWorkspace,
  onOpenFileTree,
  itemRef,
  itemStyle,
  sortableBindings,
  isDragging = false,
}: {
  tab: WorkspaceTabState;
  isActiveWorkspace: boolean;
  isExpanded: boolean;
  activateTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  toggleWorkspaceExpanded: (workspacePath: string) => void;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
  ) => void;
  onStartDraftInWorkspace: (targetWorkspacePath: string, targetWorkspaceIdentity?: string) => void;
  taskItems: ZCodeTaskMeta[];
  taskListLoading: boolean;
  taskListHasMore: boolean;
  taskListHasUnread?: boolean;
  /** 组内在跑的工作流 run 数；项目收起时在未读点旁画脉冲灯（>1 带数量）。 */
  taskListLiveWorkflowCount?: number;
  onShowMoreTasks: () => void;
  reconnectingRemoteWorkspaceKeys: string[];
  remoteWorkspaceErrorByWorkspaceKey: Record<string, string>;
  reconnectingRemoteWorkspaceLogsByWorkspaceKey: Record<string, RemoteConnectionLogEntry[]>;
  onReconnectRemoteWorkspace: (workspaceKey: string) => Promise<void>;
  onOpenFileTree?: (target: {
    workspacePath: string;
    workspaceName: string;
    workspaceIdentity?: string;
    workspaceRemoteSessionId?: string;
  }) => void;
  itemRef?: (node: HTMLLIElement | null) => void;
  itemStyle?: CSSProperties;
  sortableBindings?: SortableBindings;
  isDragging?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  // SRC-610:R005: the row reads only the active task. Subscribing to the whole
  // workspace state object re-rendered every row on every workspace write.
  const activeTaskId = useZCodeSessionStore(
    (state) => selectWorkspaceZCodeState(state, tab.workspacePath, tab.workspaceIdentity).activeTaskId,
  );
  const removeTaskState = useZCodeSessionStore((state) => state.removeTaskState);
  const upsertOptimisticTaskListItem = useZCodeSessionStore(
    (state) => state.upsertOptimisticTaskListItem,
  );
  const removeOptimisticTaskListItem = useZCodeSessionStore(
    (state) => state.removeOptimisticTaskListItem,
  );
  const setTaskUnreadIndicator = useZCodeSessionStore((state) => state.setTaskUnreadIndicator);
  const services = useWorkspaceServices(
    tab.workspacePath,
    tab.remoteSessionId,
    tab.workspaceIdentity,
    tab.remoteTarget,
  );
  const baseServices = useBaseWorkspaceServices();
  const zcodeTaskService = services.zcodeTaskService;
  const taskItemsRef = useRef(taskItems);
  taskItemsRef.current = taskItems;
  const findCurrentTaskItem = useCallback((taskId: string) => {
    // 流式刷新会重建 taskItems 数组，任务操作回调如果直接依赖数组，
    // 即使任务语义没变也会换引用，继续击穿 TaskListItem 的 memo。
    // 用 ref 在调用时读取最新列表，既保持回调稳定，也避免乐观更新拿到过期 meta。
    return taskItemsRef.current.find((task) => task.taskId === taskId) ?? null;
  }, []);
  const isHomeWorkspace = isHomeWorkspacePath(tab.workspacePath);
  const readOnlyReason =
    tab.availability === "unavailable-local-directory"
      ? intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" })
      : undefined;
  const remoteWorkspaceKey = buildWorkspaceSessionKey(tab);
  const isRemoteWorkspace = Boolean(
    tab.remoteSessionId || tab.remoteTarget || tab.workspaceIdentity,
  );
  const isDisconnectedRemoteWorkspace = Boolean(isRemoteWorkspace && !tab.remoteSessionId);
  const isReconnectPending = Boolean(
    isDisconnectedRemoteWorkspace && reconnectingRemoteWorkspaceKeys.includes(remoteWorkspaceKey),
  );
  const remoteWorkspaceError = remoteWorkspaceErrorByWorkspaceKey[remoteWorkspaceKey];
  const workspaceSidebarLabel = formatRemoteWorkspaceDisplayLabel(tab.label, tab.remoteTarget);
  const sshWorkspaceTooltipDetails = getSshWorkspaceTooltipDetails(tab);
  const reconnectRuntimeLogs =
    reconnectingRemoteWorkspaceLogsByWorkspaceKey[remoteWorkspaceKey] ?? [];
  const showRemoteConnectionErrorNotice = Boolean(
    // 远程项目只要处于“断连”就显示叹号，会把“尚未连接/已断开但无错误”和“真实连接失败”混在一起，
    // 用户看到列表里的 warning 图标时无法判断是否真有故障。
    // 这里收敛成只有存在连接错误正文时才显示叹号，普通未连接状态仅保留重连入口。
    isDisconnectedRemoteWorkspace && !isReconnectPending && remoteWorkspaceError?.trim(),
  );
  const showReconnectAction = Boolean(isDisconnectedRemoteWorkspace);
  const showFileTreeAction = Boolean(onOpenFileTree && !isDisconnectedRemoteWorkspace);
  // T-546: a row that mounts already expanded must not play the reveal keyframe.
  // A data-only refresh can remount the row (section regroup, folder filter,
  // reconnect recovery), and every remount used to look like "this folder opened
  // again" on every poll. Arm the animation on a real state change only; a
  // remount starts unarmed, so it comes back silent.
  const previousExpandedRef = useRef(isExpanded);
  const revealArmedRef = useRef(false);
  if (previousExpandedRef.current !== isExpanded) {
    previousExpandedRef.current = isExpanded;
    revealArmedRef.current = true;
  }
  const revealArmed = revealArmedRef.current;
  const showRemoteSkillSyncAction = shouldShowRemoteSyncActions({
    remoteSessionId: tab.remoteSessionId,
    remoteTarget: tab.remoteTarget,
    clientMode: "desktop-continuous" as const,
    hasLocalSourceService: Boolean(baseServices.skillSyncService),
  });
  // 远端工作区在“重连中”时，之前只有轻微背景呼吸效果，
  // 在侧边栏高密度列表里不够醒目，用户很难快速判断哪个容器仍在连接。
  // 这里复用 BorderBeam，只在重连进行中激活，让连接态反馈更清晰，
  // 同时避免在普通空闲态或断连态误显示为“仍在运行”。
  const shouldShowRemoteConnectingBorderBeam = isReconnectPending;
  const [isRemoteErrorCopied, setIsRemoteErrorCopied] = useState(false);
  const [remoteSkillSyncOpen, setRemoteSkillSyncOpen] = useState(false);
  const [remoteMcpSyncOpen, setRemoteMcpSyncOpen] = useState(false);
  const [remotePluginSyncOpen, setRemotePluginSyncOpen] = useState(false);
  const v4Conversation = useOptionalV4Conversation();
  const [workspaceRowHovered, setWorkspaceRowHovered] = useState(false);
  const [workspaceRowFocusWithin, setWorkspaceRowFocusWithin] = useState(false);
  const [workspaceActionMenuOpen, setWorkspaceActionMenuOpen] = useState(false);
  const [isHoverNone] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(hover: none)").matches,
  );
  const shouldMountWorkspaceRowActions =
    // workspace action 以前常驻 DOM，仅靠 opacity 隐藏；相邻 tooltip 会在
    // 浮层定位完成前误认隐藏 trigger，短暂显示到错误位置。改为交互时挂载，菜单打开时保活。
    workspaceRowHovered || workspaceRowFocusWithin || workspaceActionMenuOpen || isHoverNone;
  const remoteErrorCopyResetRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (remoteErrorCopyResetRef.current !== null) {
        window.clearTimeout(remoteErrorCopyResetRef.current);
      }
    };
  }, []);

  // ZAICODE (SRC-044) "project = MAIN": a click on the row opens MAIN; set below, once MAIN is known.
  const zaicodeOpenMainRef = useRef<() => boolean>(() => false);
  const handleWorkspaceOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (isDisconnectedRemoteWorkspace) {
        return;
      }
      if (zaicodeOpenMainRef.current()) {
        return;
      }

      // workspace 草稿导航本身会把 workspace 标记为展开。
      // 之前在 Collapsible 的 onOpenChange 里无论展开/收起都先激活 workspace，
      // 收起后的下一次点击会先被激活路径展开，再被 toggleWorkspaceExpanded 反向切回收起，
      // 表现出来就是"收起后再也打不开"。
      // 这里把职责拆开：展开时只走草稿导航；收起时只做 toggle，避免两条状态更新互相抵消。
      // ZAICODE: first click on an inactive project opens a new session there
      // (never collapses it); only a click on the already-active project toggles.
      if (!isActiveWorkspace) {
        onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
        return;
      }
      if (nextOpen) {
        if (!isExpanded) {
          // workspace 行表达“打开这个 workspace”，不是恢复它上次选中的 session。
          // 统一走上层草稿导航事务，让 workspace identity、group/pane 清理和 draft 聚焦一起收口。
          onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
        }
      } else if (isExpanded) {
        toggleWorkspaceExpanded(tab.workspacePath);
      }
    },
    [
      isDisconnectedRemoteWorkspace,
      isActiveWorkspace,
      isExpanded,
      onStartDraftInWorkspace,
      tab.workspaceIdentity,
      tab.workspacePath,
      toggleWorkspaceExpanded,
    ],
  );

  const handleSelectTask = useCallback(
    (taskId: string) => {
      recordSessionClick(taskId);
      // 性能优化：上层 handleSelectTask 已经会按 workspacePath 激活 tab。
      // 这里重复 activate 会额外触发一轮 tab store 更新，把整列 workspace 行都带着重渲染一次。
      onSelectTask(tab.workspacePath, taskId, tab.workspaceIdentity);
    },
    [onSelectTask, tab.workspaceIdentity, tab.workspacePath],
  );

  const handleActionMouseDown = useCallback((event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleActionMenuClick = useCallback((event: MouseEvent<HTMLElement>) => {
    // DropdownMenuContent 虽然通过 Portal 渲染到行外，React 合成 click 仍会沿组件树
    // 冒泡到外层 CollapsibleTrigger。收起的 workspace 点“移除”时，会先 closeTab，再被展开回调
    // 当成“打开 workspace”重新 addTab，表现为删不掉。菜单层统一截断 click，保留菜单选择与键盘语义。
    event.stopPropagation();
  }, []);

  const handleCreateThreadClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (readOnlyReason) {
        return;
      }
      onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
    },
    [onStartDraftInWorkspace, readOnlyReason, tab.workspaceIdentity, tab.workspacePath],
  );

  const queueZaicodeCommand = useZaicodePendingCommand((state) => state.queue);
  const zaicodeMainKey = tab.workspaceIdentity?.trim() || tab.workspacePath;
  const zaicodeMainSessionId = useZaicodeMainSessionId(zaicodeMainKey);
  // T-480 (SRC-343): hover Ctrl+V pastes to THIS project's MAIN session, off-pane.
  const zaicodePasteHoverTarget = useMemo(
    () =>
      zaicodeMainSessionId
        ? {
            projectKey: zaicodeMainKey,
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            sessionId: zaicodeMainSessionId,
            label: tab.label || tab.workspacePath,
          }
        : null,
    [zaicodeMainKey, zaicodeMainSessionId, tab.label, tab.workspaceIdentity, tab.workspacePath],
  );
  const setZaicodeProjectPasteHover = useCallback(
    (hovered: boolean) => {
      setZaicodeSidebarPasteHover(hovered ? zaicodePasteHoverTarget : null);
    },
    [zaicodePasteHoverTarget],
  );
  const armZaicodeMain = useZaicodeMainSessions((state) => state.arm);
  const startSaipenPending = useRef(false);
  const startFreshSaipen = useCallback(() => {
    // START 的新会话就是本项目的 MAIN（铁槽位）。
    armZaicodeMain(zaicodeMainKey);
    queueZaicodeCommand(tab.workspacePath, ZAICODE_SAIPEN_CONTINUE_COMMAND, { workspaceIdentity: tab.workspaceIdentity });
    onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
  }, [
    armZaicodeMain,
    onStartDraftInWorkspace,
    queueZaicodeCommand,
    tab.workspaceIdentity,
    tab.workspacePath,
    zaicodeMainKey,
  ]);
  const startSaipen = useCallback(async () => {
    if (readOnlyReason || startSaipenPending.current) return;
    startSaipenPending.current = true;
    // PLAY activates the shell, then reads the durable task list. The row's taskItems can
    // still be empty while a cold project is hydrating; treating that as an empty project
    // creates a second MAIN session.
    activateTab(tab.id);
    let tasks: ZCodeTaskMeta[];
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      tasks = await Promise.race([
        zcodeTaskService.listTasks({
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Project sessions did not load within 5 seconds.")),
            5_000,
          );
        }),
      ]);
    } catch (error) {
      logger.warn("[WorkspaceSidebarItem] START could not load project sessions", { error });
      toast(
        zaicodeActiveText("zaicode.projectRow.startLoadFailed", { reason: error instanceof Error ? error.message : String(error) }),
        { variant: "warning" },
      );
      startSaipenPending.current = false;
      return;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    // SRC-044：▶ 不再每次新建会话——先接着 MAIN（或被打断的会话）继续，确实无可继续时才新开 MAIN。
    const briefs = tasks.map((task) =>
      zaicodeSessionBriefOf(task, zaicodeMainKey, { workspacePath: tab.workspacePath }),
    );
    const decision = decideZaicodeProjectStart(zaicodeMainSessionId, briefs);
    if (decision.action === "fresh") {
      startFreshSaipen();
      startSaipenPending.current = false;
      return;
    }
    if (decision.action === "open") {
      recordSessionClick(decision.sessionId);
      onSelectTask(tab.workspacePath, decision.sessionId, tab.workspaceIdentity);
      toast(`START: ${whyText(decision)}.`);
      startSaipenPending.current = false;
      return;
    }
    playZaicodeSound("ui.toggle");
    recordSessionClick(decision.sessionId);
    onSelectTask(tab.workspacePath, decision.sessionId, tab.workspaceIdentity);
    const handle = createZaicodeContinueHandle({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      taskService: services.zcodeTaskService,
      agentService: services.zcodeAgentService,
    });
    void handle
      .send(decision.sessionId, decision.command)
      .then(() => {
        if (decision.makeMain)
          useZaicodeMainSessions.getState().setMain(zaicodeMainKey, decision.sessionId);
        toast(`START: ${whyText(decision)} → ${describeZaicodeContinueCommand(decision.command)}`);
      })
      .catch((error: unknown) => {
        logger.warn("[WorkspaceSidebarItem] START continue failed", { error });
        toast(
          zaicodeActiveText("zaicode.projectRow.startContinueFailed", { reason: error instanceof Error ? error.message : String(error) }),
          { variant: "warning" },
        );
      })
      .finally(() => {
        startSaipenPending.current = false;
      });
  }, [
    activateTab,
    onSelectTask,
    readOnlyReason,
    services.zcodeAgentService,
    services.zcodeTaskService,
    zcodeTaskService,
    startFreshSaipen,
    tab.remoteSessionId,
    tab.id,
    tab.workspaceIdentity,
    tab.workspacePath,
    zaicodeMainKey,
    zaicodeMainSessionId,
  ]);
  // SRC-062: the row's diamond is a switch -- on, the project row IS a session (MAIN) and the
  // others are its children; off, the row is a folder again. It no longer repeats the row click.
  const zaicodeMainToggleRef = useRef<() => void>(() => undefined);
  const handleZaicodeMainClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    zaicodeMainToggleRef.current();
  }, []);
  const handleStartSaipenClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      startSaipen();
    },
    [startSaipen],
  );

  const handleRemoveWorkspace = useCallback(async () => {
    const workspaceKey = tab.workspaceIdentity?.trim() || tab.workspacePath;
    logger.debug("[WorkspaceSidebarItem] 移除 workspace", {
      isExpanded,
      workspaceKey,
    });

    closeTab(tab.id);
    releaseWorkspaceRuntimeAfterProjectRemoval({
      tab: {
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
      },
      zcodeTaskService,
    });
    // 移除 workspace 只是移除入口和连接历史，不代表用户要隐藏历史任务：
    // 这里只失效缓存，保留 sqlite 任务索引原状态，避免重连同一 SSH workspace 后任务像“丢了”。
    invalidateTaskQueryCacheByScopes([
      {
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      },
    ]);

    if (!isRemoteWorkspace) {
      void scanWindowsReservedDeviceNameFiles(baseServices.fileService, tab.workspacePath)
        .then((result) => {
          if (result.findings.length === 0) {
            return;
          }
          const firstFinding = result.findings[0] ?? tab.workspacePath;
          toast(
            intl.formatMessage(
              { id: "workspaceSidebar.windowsReservedNameRisk" },
              { count: result.findings.length, path: firstFinding },
            ),
            { durationMs: 8_000, variant: "warning" },
          );
        })
        .catch((error: unknown) => {
          // Windows 保留设备名扫描只是移除后的兼容风险提示，失败不能影响 workspace 生命周期释放。
          logger.debug("[WorkspaceSidebarItem] Windows 保留名风险扫描失败", {
            workspaceKey,
            error,
          });
        });
    }
  }, [
    baseServices.fileService,
    closeTab,
    intl,
    isExpanded,
    isRemoteWorkspace,
    tab.id,
    tab.workspaceIdentity,
    tab.workspacePath,
    zcodeTaskService,
  ]);

  const handleReconnectRemoteWorkspace = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (!isDisconnectedRemoteWorkspace || isReconnectPending) {
        return;
      }

      void onReconnectRemoteWorkspace(remoteWorkspaceKey);
    },
    [
      isDisconnectedRemoteWorkspace,
      isReconnectPending,
      onReconnectRemoteWorkspace,
      remoteWorkspaceKey,
    ],
  );

  const handleOpenWorkspaceFileTree = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (isDisconnectedRemoteWorkspace || readOnlyReason || !onOpenFileTree) {
        return;
      }

      onOpenFileTree({
        workspacePath: tab.workspacePath,
        workspaceName: tab.label,
        workspaceIdentity: tab.workspaceIdentity,
        workspaceRemoteSessionId: tab.remoteSessionId,
      });
    },
    [
      isDisconnectedRemoteWorkspace,
      onOpenFileTree,
      readOnlyReason,
      tab.label,
      tab.remoteSessionId,
      tab.workspaceIdentity,
      tab.workspacePath,
    ],
  );

  // 这些 TaskList 操作以前在 JSX 中每次 render 都创建新闭包。
  // 流式事件刷新 workspace 行时，即使任务数据没变，也会穿透 TaskList/TaskListItem 的 memo。
  const handleRenameTask = useCallback(
    async (taskId: string, title: string) => {
      if (readOnlyReason) {
        return null;
      }
      const previousTask = findCurrentTaskItem(taskId);
      logger.info("[WorkspaceSidebarItem] rename service call start", {
        taskId,
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
        previousTitleLength: previousTask?.title.length,
        nextTitleLength: title.length,
      });
      let meta: ZCodeTaskMeta;
      try {
        meta = await zcodeTaskService.renameTask({
          taskId,
          workspacePath: tab.workspacePath,
          title,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        });
      } catch (error) {
        logger.error("[WorkspaceSidebarItem] rename service call failed", {
          taskId,
          workspacePath: tab.workspacePath,
          workspaceIdentity: tab.workspaceIdentity,
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      logger.info("[WorkspaceSidebarItem] rename service call resolved", {
        taskId,
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
        resolvedTitleLength: meta.title.length,
      });
      upsertOptimisticTaskListItem(tab.workspacePath, meta, tab.workspaceIdentity);
      if (tab.workspaceIdentity) {
        useRemoteTimelineTaskStore.getState().upsertTask(meta);
      }
      applyTaskQueryCacheMutation({
        previousTask: previousTask ?? meta,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: false },
      });
      logger.info("[WorkspaceSidebarItem] rename cache mutation applied", {
        taskId,
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
      });
      return meta;
    },
    [
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      readOnlyReason,
      upsertOptimisticTaskListItem,
      zcodeTaskService,
    ],
  );

  const handleSetTaskPinned = useCallback(
    async (taskId: string, pinned: boolean) => {
      if (readOnlyReason) {
        return null;
      }
      const previousTask = findCurrentTaskItem(taskId);
      if (previousTask) {
        // workspace 内 pin 以前等远端/本地 RPC 返回后才更新全局 pinned 缓存，
        // pin 区会先消失再补回来。这里先乐观同步列表成员关系，失败时回滚。
        if (tab.workspaceIdentity && pinned) {
          useRemotePinnedTaskStore.getState().upsertTask(previousTask);
          useRemoteTimelineTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        }
        if (tab.workspaceIdentity && !pinned) {
          useRemotePinnedTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
          useRemoteTimelineTaskStore.getState().upsertTask(previousTask);
        }
        applyTaskQueryCacheMutation({
          previousTask,
          nextTask: previousTask,
          previousState: { pinned: false, archived: false },
          nextState: { pinned, archived: false },
        });
      }
      try {
        const meta = await zcodeTaskService.setTaskPinned({
          taskId,
          workspacePath: tab.workspacePath,
          pinned,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        });
        playZaicodeSound("session.pin");
        removeOptimisticTaskListItem(tab.workspacePath, taskId, tab.workspaceIdentity);
        if (tab.workspaceIdentity && pinned) {
          useRemotePinnedTaskStore.getState().upsertTask(meta);
          useRemoteTimelineTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        }
        if (tab.workspaceIdentity && !pinned) {
          useRemotePinnedTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
          useRemoteTimelineTaskStore.getState().upsertTask(meta);
        }
        applyTaskQueryCacheMutation({
          previousTask: previousTask ?? meta,
          nextTask: meta,
          previousState: { pinned, archived: false },
          nextState: { pinned, archived: false },
        });
        return meta;
      } catch (error) {
        if (previousTask) {
          if (tab.workspaceIdentity && pinned) {
            useRemotePinnedTaskStore
              .getState()
              .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
            useRemoteTimelineTaskStore.getState().upsertTask(previousTask);
          }
          if (tab.workspaceIdentity && !pinned) {
            useRemotePinnedTaskStore.getState().upsertTask(previousTask);
            useRemoteTimelineTaskStore
              .getState()
              .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
          }
          applyTaskQueryCacheMutation({
            previousTask,
            nextTask: previousTask,
            previousState: { pinned, archived: false },
            nextState: { pinned: false, archived: false },
          });
        }
        throw error;
      }
    },
    [
      removeOptimisticTaskListItem,
      readOnlyReason,
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      zcodeTaskService,
    ],
  );

  const pushArchiveUndo = useZaicodeArchiveUndo((state) => state.push);
  const reportArchiveFailure = useZaicodeArchiveUndo((state) => state.fail);
  const zaicodeProjectIsMain =
    useZaicodeSidebarPrefs((state) => state.projectIsMain) && isZaicodeProductMode();
  // The MAIN session when the list still has it (a stale id counts as none, SRC-062).
  const zaicodeMainListed = zaicodeMainSessionId
    ? (taskItems.find((task) => task.taskId === zaicodeMainSessionId) ?? null)
    : null;
  const zaicodeMainTask = zaicodeProjectIsMain ? zaicodeMainListed : null;
  // MAIN 模式下项目行就是主会话；重复列成子行会把同一工作伪装成孤儿会话。
  const zaicodeChildTasks = useMemo(() => zaicodeProjectIsMain ? taskItems.filter((task) => task.taskId !== zaicodeMainSessionId) : taskItems, [taskItems, zaicodeProjectIsMain, zaicodeMainSessionId]);
  // Settings -> Sidebar (SRC-049): when session rows are listed at all - every
  // helper, only the ones working, or working + waiting for the operator.
  const zaicodeSessionsCondition = useZaicodeSidebarPrefs((state) => state.sessionsCondition);
  // T-288 (SRC-201): the A3 audit marks on the row are the operator's to show or hide.
  const zaicodeShowAuditMarks = useZaicodeSidebarPrefs((state) => state.showAuditMarks);
  const zaicodeListedTasks = useMemo(() => {
    if (!isZaicodeProductMode() || zaicodeSessionsCondition === "always") return zaicodeChildTasks;
    return zaicodeChildTasks.filter((task) => {
      if (task.taskId === zaicodeMainSessionId) return true;
      // T-628/T-633: "working" is the agent's turn. A quiet background record
      // must not keep a row listed as working forever; the BG badge reports it.
      const active = zaicodeSessionForegroundActive(task, Date.now());
      if (zaicodeSessionsCondition === "working") return active;
      return active || getTaskListAttention(task) !== null;
    });
  }, [zaicodeChildTasks, zaicodeSessionsCondition, zaicodeMainSessionId]);
  useEffect(() => {
    if (!v4Conversation?.layer || !isActiveWorkspace || !activeTaskId || zaicodeListedTasks.length === 0) {
      return;
    }
    adaptivePrefetchCoordinator.scheduleAdjacentAndDonePrefetch({
      layer: v4Conversation.layer,
      activeSessionId: activeTaskId,
      sessionIds: zaicodeListedTasks.map((t) => t.taskId),
    });
  }, [activeTaskId, isActiveWorkspace, v4Conversation?.layer, zaicodeListedTasks]);
  zaicodeOpenMainRef.current = () => {
    // 项目标题始终导航，独立箭头才折叠；避免重复点击看似无动作。
    if (!isZaicodeProductMode()) return false;
    const decision = decideZaicodeProjectClick({
      projectIsMain: zaicodeProjectIsMain,
      mainId: zaicodeMainSessionId,
      sessionIds: taskItems.map((task) => task.taskId),
      activeWorkspace: isActiveWorkspace,
      activeTaskId: isActiveWorkspace ? (activeTaskId ?? null) : null,
      mainEmpty: Boolean(zaicodeMainListed && zaicodeSessionIsEmptyChat(zaicodeMainListed)),
      readableSessionIds: taskItems.filter((task) => !zaicodeSessionIsEmptyChat(task)).sort((a, b) => b.updatedAt - a.updatedAt).map((task) => task.taskId),
    });
    if (decision.action === "open") {
      // The row's own voice: the orchestra would call this click "expand" (the trigger's
      // aria-expanded), though nothing unfolds. A direct sound also claims the navigation echo.
      playZaicodeSound("sidebar.project");
      recordSessionClick(decision.sessionId);
      onSelectTask(tab.workspacePath, decision.sessionId, tab.workspaceIdentity);
    }
    else if (decision.action === "draft") {
      // An empty MAIN is replaced, not shown: the session started here becomes the row (SRC-081).
      if (zaicodeProjectIsMain && zaicodeMainListed && zaicodeSessionIsEmptyChat(zaicodeMainListed)) {
        armZaicodeMain(zaicodeMainKey);
      }
      onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
    } else toggleWorkspaceExpanded(tab.workspacePath);
    return true;
  };
  zaicodeMainToggleRef.current = () => {
    const decision = decideZaicodeMainToggle({
      mainId: zaicodeMainSessionId,
      sessions: taskItems,
      activeWorkspace: isActiveWorkspace,
      activeTaskId: isActiveWorkspace ? (activeTaskId ?? null) : null,
    });
    const store = useZaicodeMainSessions.getState();
    const titleOf = (id: string) => taskItems.find((task) => task.taskId === id)?.title || fmt("zaicode.projectRow.theSession");
    playZaicodeSound("ui.toggle");
    if (decision.action === "unset") {
      store.clearMain(zaicodeMainKey);
      toast(fmt("zaicode.projectRow.mainUnset", { project: workspaceSidebarLabel, title: titleOf(decision.sessionId) }));
      return;
    }
    if (decision.action === "set") {
      store.setMain(zaicodeMainKey, decision.sessionId);
      toast(
        zaicodeProjectIsMain
          ? fmt("zaicode.projectRow.mainSetRow", { project: workspaceSidebarLabel, title: titleOf(decision.sessionId) })
          : fmt("zaicode.projectRow.mainSet", { project: workspaceSidebarLabel, title: titleOf(decision.sessionId) }),
      );
      return;
    }
    if (readOnlyReason) return;
    // No session at all: the next one started here becomes the row.
    armZaicodeMain(zaicodeMainKey);
    onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
    toast(fmt("zaicode.projectRow.mainArmed", { project: workspaceSidebarLabel }));
  };
  /** SRC-049: middle click on a "project = MAIN" row empties MAIN in place (CLEAR) without opening it. */
  const clearZaicodeMainSession = () => {
    if (!zaicodeProjectIsMain || !zaicodeMainSessionId || readOnlyReason) return;
    const sessionId = zaicodeMainSessionId;
    playZaicodeSound("saipen.clear");
    void createZaicodeContinueHandle({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      taskService: services.zcodeTaskService,
      agentService: services.zcodeAgentService,
    })
      .clear(sessionId)
      .then(() => toast(fmt("zaicode.projectRow.mainCleared", { project: workspaceSidebarLabel })))
      .catch((error: unknown) => {
        logger.error("[WorkspaceSidebarItem] MAIN clear failed", { sessionId, error });
        toast(
          fmt("zaicode.projectRow.mainClearFailed", { project: workspaceSidebarLabel, reason: error instanceof Error ? error.message : String(error) }),
          {
            variant: "warning",
          },
        );
      });
  };
  const zaicodeSlotGroups = useZaicodeSidebarPrefs((state) => state.groups);
  const zaicodeDefaultSlot = useZaicodeSidebarPrefs((state) => state.defaultSlot);
  const zaicodeCtrlClickSlot = useZaicodeSidebarPrefs((state) => state.ctrlClickSlot);
  const zaicodeLiveIndicator = useZaicodeSidebarPrefs((state) => state.liveProjectIndicator);
  const zaicodeDimIdle = useZaicodeSidebarPrefs((state) => state.liveFirst && state.liveDimIdle);
  const setZaicodeSlotGroup = useZaicodeSidebarPrefs((state) => state.setGroup);
  const zaicodeSlotKey = buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
  // Wave 4: this project's stable id, its folder and its pin. Reading never
  // mints -- the id is minted where the project is first registered.
  const zaicodeFolders = useZaicodeProjectFolders();
  const projectOrganizationId = resolveProjectId(zaicodeFolders, zaicodeSlotKey);
  const projectPinned = isProjectPinned(zaicodeFolders, projectOrganizationId);
  const projectFolderId = folderOfProject(zaicodeFolders, projectOrganizationId);
  const toggleProjectPin = () => zaicodeFolders.setPinned(projectOrganizationId, !projectPinned);
  const zaicodeSlotGroup = slotGroupOf(zaicodeSlotGroups, zaicodeSlotKey, zaicodeDefaultSlot);
  const zaicodeNextCtrlClickSlot = zaicodeCtrlClickTarget(zaicodeSlotGroup, zaicodeCtrlClickSlot, zaicodeDefaultSlot);
  const zaicodeProjectOff = useZaicodeProjectDisabled(
    isZaicodeProductMode() ? zaicodeSlotKey : null,
  );
  const zaicodeAuditCampaigns = useZaicodeAuditStore((state) => state.campaigns);
  const zaicodeDirectorWatching = useZaicodeDirectorWatching(tab.workspacePath);
  const zaicodeDirectorAutopilotIds = useZaicodeDirectorAutopilotIds(tab.workspacePath);
  const zaicodeAuditRunning = zaicodeAuditCampaigns.some(
    (campaign) => campaign.workspacePath === tab.workspacePath && campaign.status === "running",
  );
  const zaicodeAuditProgress = useMemo(
    () =>
      isZaicodeProductMode()
        ? zaicodeAuditProgressFor(zaicodeAuditCampaigns, tab.workspacePath, {
            directorOwnerIds: zaicodeDirectorAutopilotIds,
          })
        : null,
    [zaicodeAuditCampaigns, tab.workspacePath, zaicodeDirectorAutopilotIds],
  );
  // ZAICODE rows keep the project name at one width: a fixed zone on the right shows the
  // status while idle and three actions (MAIN, START, more) on hover. Remote rows keep
  // upstream's layout (their reconnect / error controls need the room).
  const zaicodeCompactRow =
    isZaicodeProductMode() && !showReconnectAction && !showRemoteConnectionErrorNotice;
  // SRC-043: a compact row mounts its three actions once and swaps status <-> actions with
  // CSS group-hover, so moving the pointer over the list costs no React render at all.
  const zaicodeHoverZone = zaicodeCompactRow && !isHoverNone;
  const mountRowActions = zaicodeHoverZone || shouldMountWorkspaceRowActions;
  const zoneActionClass =
    zaicodeHoverZone && !workspaceActionMenuOpen
      ? "hidden group-hover:flex group-focus-within:flex"
      : undefined;
  const zoneStatusClass = zaicodeHoverZone
    ? workspaceActionMenuOpen
      ? "hidden"
      : "group-hover:hidden group-focus-within:hidden"
    : undefined;
  // SRC-048: a session the open chat reports as running counts even when the list has not caught up.
  const zaicodeLiveRunIds = useZaicodeLiveRunIds(tab.workspacePath);
  // SRC-081: one minute tick, so a session that went quiet turns from "working" into STALLED by itself.
  const zaicodeStallNow = useZaicodeGatedNow(() => 60_000);
  // SRC-610:R005: one memoized pass set per input change instead of six array
  // passes over every task on every render of every project row.
  const {
    zaicodeTestActivities,
    zaicodeTestsCount,
    zaicodeRunningCount,
    zaicodeBackgroundCount,
    zaicodeBackgroundStaleCount,
    zaicodeStalledTasks,
    zaicodeStalledSince,
    zaicodeWaitingCount,
  } = useMemo(() => {
    const zaicodeTestActivities = taskItems.map((task) => getTaskListRowActivity(task)?.testActivity).filter((activity) => activity !== undefined);
    const zaicodeTestsCount = zaicodeTestActivities.reduce((count, activity) => count + activity.count, 0);
    const zaicodeRunningCount = isZaicodeProductMode()
      ? new Set([
          ...taskItems.filter((task) => zaicodeSessionForegroundActive(task, zaicodeStallNow)).map((task) => task.taskId),
          ...zaicodeLiveRunIds,
        ]).size
      : 0;
    // T-628: background work is its own fact. A finished turn must not keep the
    // agent's WORKING mark alive, so the row shows a separate compact BG count.
    const zaicodeBackgroundTasks = isZaicodeProductMode()
      ? taskItems.filter((task) => zaicodeSessionBackgroundActive(task))
      : [];
    const zaicodeBackgroundCount = zaicodeBackgroundTasks.length;
    // T-633: a live background claim that has gone quiet is reported as stale,
    // never as the agent working.
    const zaicodeBackgroundStaleCount = zaicodeBackgroundTasks.filter((task) =>
      zaicodeSessionBackgroundStale(task, zaicodeStallNow),
    ).length;
    // Active in the feed but silent for hours: it does not count as working and the row says so.
    const zaicodeStalledTasks: ZCodeTaskMeta[] = isZaicodeProductMode()
      ? taskItems.filter(
          (task) =>
            zaicodeSessionStalled(task, zaicodeStallNow) &&
            // A background-only record is reported by the BG badge, not as a stalled turn.
            !zaicodeSessionBackgroundActive(task) &&
            !zaicodeLiveRunIds.includes(task.taskId),
        )
      : [];
    const zaicodeStalledSince = zaicodeStalledTasks.reduce((oldest, task) => {
      const last = zaicodeSessionLastHeard(task);
      return oldest === 0 ? last : Math.min(oldest, last);
    }, 0);
    const zaicodeWaitingCount = isZaicodeProductMode()
      ? taskItems.filter(
          (task) => getTaskListAttention(task) !== null || Boolean(task.pendingInteraction),
        ).length
      : 0;
    return {
      zaicodeTestActivities,
      zaicodeTestsCount,
      zaicodeRunningCount,
      zaicodeBackgroundCount,
      zaicodeBackgroundStaleCount,
      zaicodeStalledTasks,
      zaicodeStalledSince,
      zaicodeWaitingCount,
    };
  }, [taskItems, zaicodeLiveRunIds, zaicodeStallNow]);
  // SRC-051: in the "project = MAIN" view the leading glyph already spins while
  // MAIN works; the trailing badge must not repeat the same glyph in one row.
  const zaicodeMainGlyphWorking =
    zaicodeProjectIsMain &&
    Boolean(
      zaicodeMainTask &&
      (zaicodeLiveRunIds.includes(zaicodeMainTask.taskId) || zaicodeSessionForegroundActive(zaicodeMainTask, zaicodeStallNow)),
    );
  // SRC-051: "working for" mini — when the longest current working streak began.
  // SRC-058: read from the run clock the sidebar feeds (projectLiveOf), never
  // from the session's createdAt, which counts a days-old MAIN session's age.
  const zaicodeWorkingSince = useMemo(() => {
    if (!isZaicodeProductMode() || zaicodeRunningCount === 0) return 0;
    const now = Date.now();
    let since = 0;
    for (const task of taskItems) {
      if (!zaicodeSessionForegroundActive(task, Date.now())) {
        // SRC-081: an idle session must be OBSERVED idle. Skipping it left its streak open
        // forever, so Stop -> change model -> continue picked up the old start ("11h 29m").
        // A Stop by the operator ends the streak at once; anything else after the grace.
        zaicodeRunClock.observe(task.taskId, false, 0, now);
        if (getTaskListRowActivity(task)?.phase === "completedInterrupted") zaicodeRunClock.end(task.taskId);
        continue;
      }
      const startedAt = zaicodeRunClock.observe(
        task.taskId,
        true,
        getTaskListRowActivity(task)?.lastActivityAt ?? task.updatedAt ?? 0,
        now,
      );
      if (startedAt > 0) since = since === 0 ? startedAt : Math.min(since, startedAt);
    }
    return since;
  }, [taskItems, zaicodeRunningCount]);
  // Project freshness includes session activity and SAIPEN's board checkpoint.
  const zaicodeProjectFreshness = useZaicodeSidebarPrefs((state) => state.projectFreshness);
  const zaicodeProjectTitleFont = useZaicodeSidebarPrefs((state) => state.projectTitleFont);
  const zaicodeProjectTitleSize = useZaicodeSidebarPrefs((state) => state.projectTitleSize);
  const zaicodeProjectTitleBold = useZaicodeSidebarPrefs((state) => state.projectTitleBold);
  const zaicodeProjectTitleUnderline = useZaicodeSidebarPrefs(
    (state) => state.projectTitleUnderline,
  );
  const zaicodeProjectOnColor = useZaicodeSidebarPrefs((state) => state.projectOnColor);
  const zaicodeProjectOffColor = useZaicodeSidebarPrefs((state) => state.projectOffColor);
  const zaicodeProjectOnOpacity = useZaicodeSidebarPrefs((state) => state.projectOnOpacity);
  const zaicodeProjectOffOpacity = useZaicodeSidebarPrefs((state) => state.projectOffOpacity);
  const zaicodeSessionLastActivity = useMemo(
    () => taskItems.reduce((latest, task) => Math.max(latest, task.updatedAt ?? 0), 0),
    [taskItems],
  );
  /** Restores archived sessions (Ctrl+Z after a one-click archive in ZAICODE). */
  const restoreArchivedTasks = useCallback(
    async (tasks: readonly ZCodeTaskMeta[]) => {
      for (const task of tasks) {
        const meta = await zcodeTaskService.unarchiveTask({
          taskId: task.taskId,
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        });
        applyTaskQueryCacheMutation({
          previousTask: task,
          nextTask: meta,
          previousState: { pinned: false, archived: true },
          nextState: { pinned: false, archived: false },
        });
        // 恢复后立即放回侧栏列表：只改 query cache 时，行要等 sessions-index 下一次推送才出现，
        // 操作员会以为 Ctrl+Z 没生效。
        upsertOptimisticTaskListItem(tab.workspacePath, meta, tab.workspaceIdentity);
        if (tab.workspaceIdentity) {
          useRemoteTimelineTaskStore.getState().upsertTask(meta);
        }
        // The session is active again, so its live marker comes back. The
        // archive was never touched by the retirement.
        useDriftCaptureStore
          .getState()
          .restoreMarker(task.taskId, tab.workspacePath, tab.workspaceIdentity);
      }
    },
    [tab.workspaceIdentity, tab.workspacePath, upsertOptimisticTaskListItem, zcodeTaskService],
  );
  const archiveTaskNow = useCallback(
    async (taskId: string) => {
      const previousTask = findCurrentTaskItem(taskId);
      const meta = await zcodeTaskService.archiveTask({
        taskId,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      });
      removeTaskState(tab.workspacePath, taskId, tab.workspaceIdentity);
      if (tab.workspaceIdentity) {
        useRemoteTimelineTaskStore
          .getState()
          .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        useRemotePinnedTaskStore
          .getState()
          .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
      }
      applyTaskQueryCacheMutation({
        previousTask: previousTask ?? meta,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: true },
      });
      // The session left the active list, so its live marker retires with it.
      // The captured evidence on disk is untouched: the archive stays.
      useDriftCaptureStore
        .getState()
        .retireMarker(taskId, tab.workspacePath, tab.workspaceIdentity);
      return meta;
    },
    [
      findCurrentTaskItem,
      removeTaskState,
      tab.workspaceIdentity,
      tab.workspacePath,
      zcodeTaskService,
    ],
  );
  // ZAICODE: archive every idle session of this project in one click; running ones stay visible.
  const archiveAllIdleTasks = useCallback(async (): Promise<ZaicodeArchiveBatch | null> => {
    if (readOnlyReason) return null;
    // T-628: a stale background record is not a running agent; it must not make
    // "clear idle" refuse forever. Live work (foreground or fresh background) stays.
    const running = new Set(
      taskItemsRef.current.filter((task) => zaicodeSessionWorking(task, Date.now())).map((task) => task.taskId),
    );
    let candidates: ZCodeTaskMeta[];
    try {
      candidates = await zcodeTaskService.listTasks({
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      });
    } catch (error) {
      logger.error("[WorkspaceSidebarItem] archive all: list failed", { error });
      candidates = [...taskItemsRef.current];
    }
    const archived: ZCodeTaskMeta[] = [];
    for (const task of candidates) {
      if (running.has(task.taskId)) continue;
      try {
        archived.push(await archiveTaskNow(task.taskId));
      } catch (error) {
        logger.error("[WorkspaceSidebarItem] archive all: task failed", {
          taskId: task.taskId,
          error,
        });
      }
    }
    if (archived.length === 0) return null;
    return {
      count: archived.length,
      label: `${archived.length} session${archived.length === 1 ? "" : "s"} in ${workspaceSidebarLabel}`,
      restore: () => restoreArchivedTasks(archived),
    };
  }, [
    archiveTaskNow,
    readOnlyReason,
    restoreArchivedTasks,
    tab.workspaceIdentity,
    tab.workspacePath,
    workspaceSidebarLabel,
    zcodeTaskService,
  ]);
  const handleArchiveAllTasks = useCallback(async () => {
    pushZaicodeArchiveBatch(await archiveAllIdleTasks());
  }, [archiveAllIdleTasks]);
  // SRC-044 CLEAR ALL DONE: archives exactly the sessions it names (the finished helpers).
  // T-299: every named task is accounted for in the batch -- archived, skipped (running
  // under us), failed with its reason -- because CLEAR ALL DONE now reports per-item
  // results and a silently dropped request looks exactly like a finished one.
  const archiveSomeTasks = useCallback(
    async (taskIds: readonly string[]): Promise<ZaicodeArchiveBatch | null> => {
      if (readOnlyReason) return null;
      const running = new Set(
        taskItemsRef.current.filter((task) => zaicodeSessionWorking(task, Date.now())).map((task) => task.taskId),
      );
      const archived: ZCodeTaskMeta[] = [];
      const archivedIds: string[] = [];
      const skippedIds: string[] = [];
      const failedIds: { sessionId: string; reason: string }[] = [];
      for (const taskId of taskIds) {
        if (running.has(taskId)) {
          skippedIds.push(taskId);
          continue;
        }
        try {
          archived.push(await archiveTaskNow(taskId));
          archivedIds.push(taskId);
        } catch (error) {
          logger.error("[WorkspaceSidebarItem] clear done: archive failed", { taskId, error });
          failedIds.push({ sessionId: taskId, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      // null only when the row did nothing at all (read-only, or everything still
      // running); the caller reports that as skipped. A count-0 batch still reports
      // per-item failures, so a failed archive is never dressed up as a skip.
      if (archived.length === 0 && failedIds.length === 0) return null;
      return {
        count: archived.length,
        label: `${archived.length} session${archived.length === 1 ? "" : "s"} in ${workspaceSidebarLabel}`,
        restore: () => restoreArchivedTasks(archived),
        archivedIds,
        skippedIds,
        failedIds,
      };
    },
    [archiveTaskNow, readOnlyReason, restoreArchivedTasks, workspaceSidebarLabel],
  );
  useEffect(() => {
    if (!isZaicodeProductMode() || readOnlyReason) return;
    return registerZaicodeArchiveSome(zaicodeSlotKey, archiveSomeTasks);
  }, [archiveSomeTasks, readOnlyReason, zaicodeSlotKey]);
  useEffect(() => {
    if (!isZaicodeProductMode() || readOnlyReason) return;
    return registerZaicodeArchiveAll(zaicodeSlotKey, archiveAllIdleTasks);
  }, [archiveAllIdleTasks, readOnlyReason, zaicodeSlotKey]);
  const handleArchiveTask = useCallback(
    async (taskId: string) => {
      if (readOnlyReason) {
        return null;
      }
      if (isZaicodeProductMode()) {
        try {
          const archivedMeta = await archiveTaskNow(taskId);
          pushArchiveUndo({
            label: `"${archivedMeta.title || taskId}"`,
            restore: () => restoreArchivedTasks([archivedMeta]),
          });
          return archivedMeta;
        } catch (error) {
          logger.error("[WorkspaceSidebarItem] archive failed", { taskId, error });
          reportArchiveFailure(error);
          return null;
        }
      }
      const previousTask = findCurrentTaskItem(taskId);
      const meta = await zcodeTaskService.archiveTask({
        taskId,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      });
      removeTaskState(tab.workspacePath, taskId, tab.workspaceIdentity);
      if (tab.workspaceIdentity) {
        useRemoteTimelineTaskStore
          .getState()
          .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        useRemotePinnedTaskStore
          .getState()
          .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
      }
      applyTaskQueryCacheMutation({
        previousTask: previousTask ?? meta,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: true },
      });
      // Retirement removes the live marker only; the evidence archive stays.
      useDriftCaptureStore
        .getState()
        .retireMarker(taskId, tab.workspacePath, tab.workspaceIdentity);
      return meta;
    },
    [
      archiveTaskNow,
      pushArchiveUndo,
      reportArchiveFailure,
      restoreArchivedTasks,
      removeTaskState,
      readOnlyReason,
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      zcodeTaskService,
    ],
  );

  const handleSetTaskUnread = useCallback(
    async (taskId: string, unread: boolean) => {
      if (readOnlyReason) {
        return null;
      }
      const previousTask = findCurrentTaskItem(taskId);
      const meta = await zcodeTaskService.setTaskUnread({
        taskId,
        workspacePath: tab.workspacePath,
        unread,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      });
      setTaskUnreadIndicator(tab.workspacePath, taskId, unread, tab.workspaceIdentity);
      upsertOptimisticTaskListItem(tab.workspacePath, meta, tab.workspaceIdentity);
      if (tab.workspaceIdentity) {
        useRemoteTimelineTaskStore.getState().upsertTask(meta);
      }
      applyTaskQueryCacheMutation({
        previousTask: previousTask ?? meta,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: false },
      });
      return meta;
    },
    [
      setTaskUnreadIndicator,
      readOnlyReason,
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      upsertOptimisticTaskListItem,
      zcodeTaskService,
    ],
  );

  const handleCopyRemoteWorkspaceError = useCallback(() => {
    if (!remoteWorkspaceError || remoteWorkspaceError.trim().length === 0) {
      return;
    }

    navigator.clipboard.writeText(remoteWorkspaceError).then(() => {
      setIsRemoteErrorCopied(true);
      if (remoteErrorCopyResetRef.current !== null) {
        window.clearTimeout(remoteErrorCopyResetRef.current);
      }
      remoteErrorCopyResetRef.current = window.setTimeout(() => {
        setIsRemoteErrorCopied(false);
        remoteErrorCopyResetRef.current = null;
      }, 1500);
    });
  }, [remoteWorkspaceError]);
  const renderWorkspaceIcon = () => {
    // workspace 行之前在 hover/展开时会把目录图标切成箭头，
    // 视觉上会多出一层“树形展开控件”的暗示；当前交互只需要保留项目图标本身，
    // 这样能减少噪音，也避免用户把它理解成独立的箭头开关。
    if (isExpanded && !isDisconnectedRemoteWorkspace) {
      return isRemoteWorkspace ? (
        <Cloud className="h-4 w-4 text-foreground-subtle" />
      ) : isHomeWorkspace ? (
        <House className="h-4 w-4 text-foreground-subtle" />
      ) : (
        <FolderOpen className="h-4 w-4 text-foreground-subtle" />
      );
    }

    return isRemoteWorkspace ? (
      <Cloud className="h-4 w-4 text-foreground-subtle" />
    ) : isHomeWorkspace ? (
      <House className="h-4 w-4 text-foreground-subtle" />
    ) : (
      <Folder className="h-4 w-4 text-foreground-subtle" />
    );
  };

  // ZAICODE：项目标题按 SAIPEN 就绪度淡淡着色（阻塞=红，进行中=金色进度，就绪=绿）。
  const zaicodeSaipen = useZaicodeSaipen(
    isZaicodeProductMode() ? tab.workspacePath : "",
    tab.workspaceIdentity,
  );
  const boardUpdatedAt = zaicodeSaipen?.updated ? Date.parse(zaicodeSaipen.updated) : 0;
  const zaicodeProjectLastActivity = Math.max(
    zaicodeSessionLastActivity,
    Number.isFinite(boardUpdatedAt) ? boardUpdatedAt : 0,
  );
  const zaicodeFreshnessColor =
    zaicodeProjectFreshness === "off"
      ? null
      : ZAICODE_FRESHNESS_COLORS[zaicodeFreshnessBucket(zaicodeProjectLastActivity, Date.now())];
  // T-41: one verdict from the read model (SAIPEN projection + sessions + workers of this project).
  const zaicodeRuntime = useZaicodeProjectRuntime(
    isZaicodeProductMode() ? tab.workspacePath : "",
    tab.workspaceIdentity,
    zaicodeSaipen,
  );
  const boardShares = saipenBoardShares(zaicodeSaipen);
  // SRC-062: the special DONE mark -- SAIPEN done, a clean board, and an A3 offer when it would see something new.
  const zaicodeDoneMark = useMemo(
    () =>
      isZaicodeProductMode() && zaicodeSaipen
        ? zaicodeProjectDoneMark({
            verdict: zaicodeRuntime?.verdict ?? null,
            board: zaicodeSaipen.counts,
            parked: zaicodeRuntime?.snapshot.protocol?.parkedWork.length ?? 0,
            campaigns: zaicodeAuditCampaigns.filter((campaign) => campaign.workspacePath === tab.workspacePath),
            stateUpdatedAt: Number.isFinite(boardUpdatedAt) ? boardUpdatedAt : 0,
            showA3Offer: zaicodeShowAuditMarks,
          })
        : null,
    [boardUpdatedAt, tab.workspacePath, zaicodeAuditCampaigns, zaicodeRuntime, zaicodeSaipen, zaicodeShowAuditMarks],
  );
  const openZaicodeAuditsHere = () => {
    // The audit centre preselects the active project; make this one active first (no new session).
    activateTab(tab.id);
    useZaicodeWorkspaceTab.getState().setTab("audits");
    openZaicodeWorkspaceView();
  };
  // SRC-043: this row is how CONTINUE ALL and the session ▶ reach this project's own host.
  const zaicodeHasSaipenRef = useRef(false);
  zaicodeHasSaipenRef.current = Boolean(zaicodeSaipen);
  useEffect(() => {
    if (!isZaicodeProductMode() || readOnlyReason) return;
    return registerZaicodeProjectContinue(
      zaicodeSlotKey,
      createZaicodeContinueHandle({
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
        taskService: services.zcodeTaskService,
        agentService: services.zcodeAgentService,
      }),
    );
  }, [
    readOnlyReason,
    services.zcodeAgentService,
    services.zcodeTaskService,
    tab.remoteSessionId,
    tab.workspaceIdentity,
    tab.workspacePath,
    zaicodeSlotKey,
  ]);
  const handleContinueTask = useCallback(
    (taskId: string) => {
      const task = findCurrentTaskItem(taskId);
      if (!task) return;
      const decision = decideZaicodeSessionContinue(
        zaicodeSessionBriefOf(task, zaicodeSlotKey, { workspacePath: tab.workspacePath }),
        zaicodeHasSaipenRef.current,
      );
      if (decision.action === "open") {
        onSelectTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        return;
      }
      const title = task.title || taskId;
      if (decision.action === "none") {
        toast(`${title}: ${whyText(decision)}`);
        return;
      }
      playZaicodeSound("ui.toggle");
      const handle = createZaicodeContinueHandle({
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
        taskService: services.zcodeTaskService,
        agentService: services.zcodeAgentService,
      });
      const sent = describeZaicodeContinueCommand(decision.command);
      void handle
        .send(taskId, decision.command)
        .then(() => toast(zaicodeActiveText("zaicode.projectRow.continued", { title, command: sent })))
        .catch((error: unknown) => {
          logger.error("[WorkspaceSidebarItem] continue failed", { taskId, error });
          toast(
            zaicodeActiveText("zaicode.projectRow.continueFailed", { title, reason: error instanceof Error ? error.message : String(error) }),
            {
              variant: "warning",
            },
          );
        });
    },
    [
      findCurrentTaskItem,
      onSelectTask,
      services.zcodeAgentService,
      services.zcodeTaskService,
      tab.remoteSessionId,
      tab.workspaceIdentity,
      tab.workspacePath,
      zaicodeSlotKey,
    ],
  );
  // ZAICODE (SRC-038): the operator's highlight for a project with work running / waiting.
  const zaicodeWorkingModel = taskItems.find((task) => zaicodeLiveRunIds.includes(task.taskId) || zaicodeSessionForegroundActive(task, zaicodeStallNow))?.model;
  const zaicodeWaitingModel = taskItems.find((task) => Boolean(task.pendingInteraction) || getTaskListAttention(task) !== null)?.model;
  const zaicodeProjectWaitingLight = useZaicodeHighlight("projectWaiting", zaicodeWaitingCount > 0, undefined, zaicodeWaitingModel);
  // Fresh REQ-005: the row reads the same connection presence as the composer mini.
  // Router-level truth (reconnecting / fallback / offline) replaces the ordinary
  // working readout instead of animating beside it.
  const zaicodePresence = useZaicodePresenceProject(zaicodeRunningCount > 0);
  const zaicodeProjectWorkingLight = useZaicodeHighlight("projectWorking", zaicodeRunningCount > 0, undefined, zaicodeWorkingModel);
  const zaicodeProjectLight = zaicodeProjectWaitingLight ?? zaicodeProjectWorkingLight;
  const readinessTint = zaicodeRuntime && zaicodeSaipen ? buildReadinessTint(zaicodeRuntime) : null;
  // Idle face of the ZAICODE row zone: working / waiting / switched off. Hover swaps it for
  // the actions in the same 60px, so nothing to the left ever moves.
  // T-798: both row densities show the same three tooltips.
  const zaicodeWorkingTitle =
    zaicodeWorkingSince > 0
      ? fmt("zaicode.projectRow.workingFor", { count: zaicodeRunningCount, time: formatZaicodeDuration(Date.now() - zaicodeWorkingSince) })
      : fmt("zaicode.projectRow.working", { count: zaicodeRunningCount });
  const zaicodeStalledTitle = fmt("zaicode.projectRow.stalled", { count: zaicodeStalledTasks.length, time: formatZaicodeDuration(Date.now() - zaicodeStalledSince) });
  const zaicodeBackgroundTitle = `${fmt("zaicode.projectRow.background", { count: zaicodeBackgroundCount })}${zaicodeBackgroundStaleCount > 0 ? ` ${fmt("zaicode.projectRow.backgroundStale", { count: zaicodeBackgroundStaleCount })}` : ""}`;
  const zaicodeRowStatus = (
    <span className="flex min-w-0 items-center gap-1 text-ui-xs tabular-nums text-foreground-subtle">
      {/* Loading lives in this fixed-height row zone, never inside the expanded
          list: an in-flow hint changes the height of this project and pushes
          every following project row down and back on each refresh. */}
      {taskListLoading ? (
        <span
          className="flex size-3.5 shrink-0 items-center justify-center"
          role="status"
          title={intl.formatMessage({ id: "taskList.loading" })}
          aria-label={intl.formatMessage({ id: "taskList.loading" })}
          data-zaicode-task-list-loading
        >
          <Spinner className="size-3 text-foreground-subtlest" />
        </span>
      ) : null}
      <ZaicodeTestsIndicator project count={zaicodeTestsCount} commands={zaicodeTestActivities.flatMap((activity) => activity.commands).slice(0, 3)} />
      <ZaicodeDriftProjectTotals workspacePath={tab.workspacePath} workspaceIdentity={tab.workspaceIdentity} />
      {zaicodeProjectOff ? (
        <span
          className="border border-border px-0.5 text-[10px] leading-3 text-foreground-subtlest"
          title={fmt("zaicode.projectRow.offHint")}
          data-zaicode-project-off-badge
        >
          {fmt("zaicode.automationStatus.offWord")}
        </span>
      ) : null}
      {/* T-620: the Director indicator is interactive, so it is NOT rendered
          here -- this zone is `group-hover:hidden`. It lives in the persistent
          sibling below the status zone instead. */}
      <ZaicodeAuditProgressChip
        progress={zaicodeAuditProgress}
        running={zaicodeAuditRunning}
        projectOff={zaicodeProjectOff}
        showMarks={zaicodeShowAuditMarks}
        watching={null}
      />
      {zaicodeLiveIndicator && zaicodeRunningCount > 0 ? (
        <span
          className="flex items-center gap-0.5"
          title={zaicodePresenceOverridesWorking(zaicodePresence) && zaicodePresence.label ? fmt("zaicode.projectRow.presence", { count: zaicodeRunningCount, state: [zaicodePresence.label, zaicodePresence.detail].filter(Boolean).join(" — ") }) : zaicodeWorkingTitle}
          data-zaicode-project-working={zaicodeRunningCount}
          data-zaicode-presence={zaicodePresence.kind}
        >
          {!zaicodeMainGlyphWorking ? <ZaicodeWorkingIcon model={zaicodeWorkingModel} className="size-3.5" /> : null}
          {zaicodeRunningCount > 1 ? zaicodeRunningCount : null}
          {zaicodePresenceOverridesWorking(zaicodePresence) && zaicodePresence.label ? (
            <ZaicodeRowPresenceIndicator presence={zaicodePresence} />
          ) : zaicodeWorkingSince > 0 ? (
            formatZaicodeDuration(Date.now() - zaicodeWorkingSince)
          ) : null}
        </span>
      ) : null}
      {zaicodeLiveIndicator && zaicodeStalledTasks.length > 0 ? (
        <span
          className="shrink-0 border border-[var(--color-warning)] px-0.5 text-[10px] leading-3 text-[var(--color-warning)]"
          title={zaicodeStalledTitle}
          data-zaicode-project-stalled={zaicodeStalledTasks.length}
        >
          {fmt("zaicode.projectRow.stallWord")} {formatZaicodeDuration(Date.now() - zaicodeStalledSince)}
        </span>
      ) : null}
      {zaicodeLiveIndicator && zaicodeBackgroundCount > 0 ? (
        <span
          className="shrink-0 border border-border px-0.5 text-[10px] leading-3 text-foreground-subtle"
          title={zaicodeBackgroundTitle}
          data-zaicode-project-background={zaicodeBackgroundCount}
          data-zaicode-project-background-stale={zaicodeBackgroundStaleCount}
        >
          BG {zaicodeBackgroundCount}
          {zaicodeBackgroundStaleCount > 0 ? ` (${fmt("zaicode.projectRow.staleCount", { count: zaicodeBackgroundStaleCount })})` : ""}
        </span>
      ) : null}
      {zaicodeLiveIndicator && zaicodeWaitingCount > 0 ? (
        <span
          className="border border-[var(--color-warning)] px-0.5 text-[10px] leading-3 text-[var(--color-warning)]"
          title={fmt("zaicode.projectRow.waiting", { count: zaicodeWaitingCount })}
        >
          ?{zaicodeWaitingCount > 1 ? zaicodeWaitingCount : ""}
        </span>
      ) : null}
    </span>
  );
  const workspaceLabelContent = (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <span className="relative flex size-4 shrink-0 items-center justify-center">
        {zaicodeProjectIsMain && zaicodeMainTask ? (
          <ZaicodeProjectMainGlyph
            task={zaicodeMainTask}
            live={zaicodeLiveRunIds.includes(zaicodeMainTask.taskId)}
          />
        ) : (
          renderWorkspaceIcon()
        )}
      </span>
      {zaicodeFreshnessColor && zaicodeProjectFreshness === "dot" ? (
        <span
          className="size-1.5 shrink-0"
          style={{ background: zaicodeFreshnessColor }}
          title={fmt(`zaicode.projectRow.lastActivity.${zaicodeFreshnessBucket(zaicodeProjectLastActivity, Date.now())}`)}
          data-zaicode-freshness={zaicodeFreshnessBucket(zaicodeProjectLastActivity, Date.now())}
        />
      ) : null}
      <div
        {...withZaicodeHighlight(
          {
            className:
              "zaicode-list-label zaicode-project-label min-w-0 flex-1 truncate px-1 text-ui-base text-foreground-subtle",
            style: {
              ...(readinessTint?.style ??
                (zaicodeFreshnessColor && zaicodeProjectFreshness === "tint"
                  ? { color: zaicodeFreshnessColor }
                  : {
                      color: undefined,
                    })),
              ...(zaicodeProjectOff
                ? { color: zaicodeProjectOffColor }
                : zaicodeProjectOnColor
                  ? { color: zaicodeProjectOnColor }
                  : {}),
              fontSize: zaicodeProjectTitleSize,
              fontWeight: zaicodeProjectTitleBold ? 700 : 400,
              textDecoration: zaicodeProjectTitleUnderline ? "underline" : "none",
              opacity:
                (zaicodeProjectOff ? zaicodeProjectOffOpacity : zaicodeProjectOnOpacity) / 100,
              ...(zaicodeProjectTitleFontFamily(zaicodeProjectTitleFont)
                ? { fontFamily: zaicodeProjectTitleFontFamily(zaicodeProjectTitleFont) }
                : {}),
            },
            title: readinessTint?.title,
          },
          zaicodeProjectLight,
        )}
        data-zaicode-readiness={zaicodeSaipen ? zaicodeRuntime?.verdict.state : undefined}
      >
        {workspaceSidebarLabel}
      </div>
      {isZaicodeProductMode() && !zaicodeProjectOff ? (
        <ZaicodeProjectResourceIndicator workspacePath={tab.workspacePath} workspaceIdentity={tab.workspaceIdentity} />
      ) : null}
      {isZaicodeProductMode() && projectFolderId !== "unfiled" ? (
        <span className="max-w-12 shrink-0 truncate border border-border px-0.5 text-ui-xs text-foreground-subtle"
          data-zaicode-project-folder={projectFolderId}
          title={fmt("zaicode.projectRow.folder", { name: zaicodeFolders.folders.find((folder) => folder.id === projectFolderId)?.name ?? "" })}>
          {zaicodeFolders.folders.find((folder) => folder.id === projectFolderId)?.name}
        </span>
      ) : null}
      {zaicodeDoneMark && !zaicodeProjectOff ? (
        <ZaicodeProjectDoneBadge mark={zaicodeDoneMark} onOfferA3={openZaicodeAuditsHere} />
      ) : null}
      {isZaicodeProductMode() ? (
        <ZaicodeProjectWorkerChips projectPath={tab.workspacePath} />
      ) : null}
      {!zaicodeCompactRow &&
      isZaicodeProductMode() &&
      zaicodeLiveIndicator &&
      zaicodeRunningCount > 0 ? (
        <span
          className="flex shrink-0 items-center gap-0.5 text-ui-xs tabular-nums text-foreground-subtle"
          title={zaicodeWorkingTitle}
          data-zaicode-project-working={zaicodeRunningCount}
        >
          {!zaicodeMainGlyphWorking ? <ZaicodeWorkingIcon model={zaicodeWorkingModel} className="size-3.5" /> : null}
          {zaicodeRunningCount > 1 ? zaicodeRunningCount : null}
          {zaicodeWorkingSince > 0 ? formatZaicodeDuration(Date.now() - zaicodeWorkingSince) : null}
        </span>
      ) : null}
      {!zaicodeCompactRow ? (
        <>
          {zaicodeLiveIndicator && zaicodeStalledTasks.length > 0 ? (
            <span
              className="shrink-0 border border-[var(--color-warning)] px-0.5 text-[10px] leading-3 text-[var(--color-warning)]"
              title={zaicodeStalledTitle}
              data-zaicode-project-stalled={zaicodeStalledTasks.length}
            >
              {fmt("zaicode.projectRow.stallWord")} {formatZaicodeDuration(Date.now() - zaicodeStalledSince)}
            </span>
          ) : null}
        </>
      ) : null}
      {!zaicodeCompactRow &&
      isZaicodeProductMode() &&
      zaicodeLiveIndicator &&
      zaicodeBackgroundCount > 0 ? (
        <span
          className="shrink-0 border border-border px-0.5 text-[10px] leading-3 text-foreground-subtle"
          title={zaicodeBackgroundTitle}
          data-zaicode-project-background={zaicodeBackgroundCount}
          data-zaicode-project-background-stale={zaicodeBackgroundStaleCount}
        >
          BG {zaicodeBackgroundCount}
          {zaicodeBackgroundStaleCount > 0 ? ` (${fmt("zaicode.projectRow.staleCount", { count: zaicodeBackgroundStaleCount })})` : ""}
        </span>
      ) : null}
      {!zaicodeCompactRow &&
      isZaicodeProductMode() &&
      zaicodeLiveIndicator &&
      zaicodeWaitingCount > 0 ? (
        <span
          className="shrink-0 border border-[var(--color-warning)] px-0.5 text-[10px] leading-3 text-[var(--color-warning)]"
          title={fmt("zaicode.projectRow.waiting", { count: zaicodeWaitingCount })}
        >
          ?{zaicodeWaitingCount > 1 ? zaicodeWaitingCount : ""}
        </span>
      ) : null}
      {!isExpanded && taskListHasUnread ? (
        <span
          aria-hidden="true"
          data-workspace-unread-indicator="true"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500 dark:bg-sky-400"
        />
      ) : null}
      {!isExpanded && taskListLiveWorkflowCount > 0 ? (
        // 工作流运行行的组头汇总：
        // 只汇总在跑的 run；已结束未确认的行不上卷。
        <span
          data-workspace-workflow-indicator="true"
          data-count={String(taskListLiveWorkflowCount)}
          aria-label={intl.formatMessage(
            { id: "taskList.workflowRun.liveCount" },
            { count: String(taskListLiveWorkflowCount) },
          )}
          className="flex shrink-0 items-center gap-1 text-ui-xs leading-none text-foreground-subtle"
        >
          <span aria-hidden="true" className={cn("size-1.5 rounded-full", STATUS_DOT.running)} />
          {taskListLiveWorkflowCount > 1 ? taskListLiveWorkflowCount : null}
        </span>
      ) : null}
      {readOnlyReason ? (
        <ControlHintTooltip title={readOnlyReason} side="right" align="center">
          <span
            role="img"
            aria-label={readOnlyReason}
            tabIndex={0}
            className="flex size-4 shrink-0 items-center justify-center"
          >
            <CircleAlert className="size-3.5 text-destructive" />
          </span>
        </ControlHintTooltip>
      ) : null}
    </div>
  );

  return (
    <li
      ref={itemRef}
      style={itemStyle}
      className={cn(
        "space-y-2",
        zaicodeDimIdle && !isActiveWorkspace && zaicodeRunningCount === 0 && zaicodeWaitingCount === 0 && "opacity-55",
      )}
      data-zaicode-project-off={zaicodeProjectOff ? "" : undefined}
    >
      <Collapsible
        className="flex flex-col gap-1"
        open={isExpanded && !isDisconnectedRemoteWorkspace}
        onOpenChange={handleWorkspaceOpenChange}
      >
        <BorderBeam
          size="line"
          colorVariant="colorful"
          duration={1.96}
          active={shouldShowRemoteConnectingBorderBeam}
          borderRadius={8}
        >
          <div
            data-zaicode-project-selected={isZaicodeProductMode() && isActiveWorkspace ? "" : undefined}
            className={cn(
              // T-630: the row can never paint past the panel edge. The trigger
              // already shrinks; the clipped box keeps an over-wide status zone
              // inside the row instead of letting its tail escape the sidebar.
              "group flex min-w-0 items-center gap-2 overflow-hidden rounded-lg transition-[background-color,box-shadow]",
              isReconnectPending
                ? "bg-brand/10 workspace-remote-connecting-breathe"
                : isDisconnectedRemoteWorkspace
                  ? "bg-warning/8"
                  : null,
              isDragging && "bg-selected shadow-xl",
            )}
          >
            {isZaicodeProductMode() ? (
              // 标题只导航到会话；独立按钮折叠列表，避免改变导航后无法再收起子会话。
              <button
                type="button"
                className="flex size-5 shrink-0 items-center justify-center text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                aria-label={fmt(isExpanded ? "zaicode.projectRow.collapseSessions" : "zaicode.projectRow.expandSessions", { project: workspaceSidebarLabel })}
                aria-expanded={isExpanded}
                disabled={isDisconnectedRemoteWorkspace}
                data-zaicode-project-fold=""
                onClick={(event) => {
                  event.stopPropagation();
                  toggleWorkspaceExpanded(tab.workspacePath);
                }}
              >
                <ChevronRight className={cn("size-3.5", isExpanded && "rotate-90")} aria-hidden="true" />
              </button>
            ) : null}
            <CollapsibleTrigger asChild>
              <div
                role="button"
                tabIndex={0}
                // SRC-058: the row plays the project cue itself. Without this the
                // generic button listener fires ui.button as a *direct* sound, and
                // the sidebar.project cue App.tsx sends right afterwards arrives as
                // an echo inside the 700 ms suppression window and is dropped, so
                // switching projects by clicking the row played a faint generic
                // click instead of the project sound. Declaring the cue also makes
                // the generic listener stand down through its existing opt-out.
                data-zaicode-sound="sidebar.project"
                data-testid={testId(TID_WORKSPACE_ITEM, tab.workspacePath)}
                className={cn(
                  buttonVariants({ variant: "ghost", size: "default" }),
                  /*
                   * CollapsibleTrigger 会自动注入 aria-expanded。
                   * 这里复用了 ghost button 变体后，会命中全局 aria-expanded:bg-surface-hover
                   * 导致 workspace 项一展开就像"被选中"一样出现背景色。
                   * 局部把 aria-expanded 样式覆盖掉，只保留 hover，避免误导激活态。
                   * 断连的 remote workspace 不能展开任务列表，因此这里也要禁掉 hover 展开态提示，
                   * 避免用户看到“可展开”的反馈却点不开，只保留 warning 背景提示当前需要先重连。
                   */
                  // SRC-070 (F): the gauge strip under this row is absolutely positioned up to
                  // --zaicode-list-label-width wide (220px by preference). Without a clip
                  // it paints over the row's own truncated title at the bottom edge.
                  "relative flex h-8 min-w-0 flex-1 justify-start gap-2 overflow-hidden rounded-lg pl-2.5 pr-1 text-left text-foreground aria-expanded:bg-transparent aria-expanded:text-foreground",
                  "hover:bg-surface-hover hover:text-foreground",
                  isDisconnectedRemoteWorkspace &&
                    "hover:bg-transparent aria-expanded:bg-transparent",
                  // ZAICODE (SRC-043): no grab hand on hover; a row is clicked far more often than
                  // dragged, and the drag still works (8 px threshold) and shows its own overlay.
                  sortableBindings &&
                    !isZaicodeProductMode() &&
                    "cursor-grab active:cursor-grabbing",
                  // ZAICODE (SRC-081): the open project is outlined. Inside the row (negative offset):
                  // the row clips its overflow, and the pixel skin zeroes box-shadow but not outline.
                  isZaicodeProductMode() && isActiveWorkspace && "bg-selected",
                )}
                onMouseEnter={() => { if (!zaicodeHoverZone) setWorkspaceRowHovered(true); setZaicodeProjectPasteHover(true); }}
                // 行在轮询刷新时可能重挂载，指针已在行内时不会再触发 mouseenter；移动即补上 hover。
                onMouseMove={() => { if (!zaicodeHoverZone) setWorkspaceRowHovered(true); setZaicodeProjectPasteHover(true); }}
                onMouseLeave={() => { if (!zaicodeHoverZone) setWorkspaceRowHovered(false); setZaicodeProjectPasteHover(false); }}
                onMouseDown={(event) => {
                  // ZAICODE: no autoscroll icon on the middle button; the release clears MAIN (onAuxClick).
                  if (event.button === 1 && zaicodeProjectIsMain) event.preventDefault();
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1 || !zaicodeProjectIsMain) return;
                  event.preventDefault();
                  event.stopPropagation();
                  clearZaicodeMainSession();
                }}
                onClickCapture={(event) => {
                  if (
                    isZaicodeProductMode() &&
                    event.shiftKey &&
                    !event.ctrlKey &&
                    !event.metaKey
                  ) {
                    // ZAICODE：Shift+点击开关项目；关闭的项目变暗，自动 agent / Scheduler 不再处理它。
                    event.preventDefault();
                    event.stopPropagation();
                    playZaicodeSound("ui.toggle");
                    void toggleZaicodeProjectDisabled(zaicodeSlotKey);
                    return;
                  }
                  if (!isZaicodeProductMode() || !(event.ctrlKey || event.metaKey)) return;
                  // ZAICODE：Ctrl+点击把项目发到下方槽位（默认 SIDE2）；已在目标槽位则拉回默认槽位，不展开/不新建会话。
                  event.preventDefault();
                  event.stopPropagation();
                  setZaicodeSlotGroup(zaicodeSlotKey, zaicodeNextCtrlClickSlot);
                }}
                onContextMenu={(event) => {
                  if (!isZaicodeProductMode()) return;
                  // ZAICODE：项目行（含文件夹图标）右键总是打开项目菜单，第一屏就是槽位选择。
                  event.preventDefault();
                  event.stopPropagation();
                  setWorkspaceRowHovered(true);
                  setWorkspaceActionMenuOpen(true);
                }}
                onFocusCapture={() => setWorkspaceRowFocusWithin(true)}
                onBlurCapture={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setWorkspaceRowFocusWithin(false);
                  }
                }}
                {...(sortableBindings?.attributes ?? {})}
                {...(sortableBindings?.listeners ?? {})}
              >
                {sshWorkspaceTooltipDetails ? (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>{workspaceLabelContent}</TooltipTrigger>
                      <TooltipContent
                        side="right"
                        align="start"
                        sideOffset={6}
                        className="max-w-80 flex-col items-start gap-2 p-2.5 text-left"
                      >
                        <span className="text-ui-sm font-medium text-tooltip-foreground">
                          {intl.formatMessage({
                            id: "workspaceSidebar.sshConnectionTitle",
                          })}
                        </span>
                        <dl className="grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-ui-sm/relaxed text-tooltip-foreground">
                          {sshWorkspaceTooltipDetails.alias ? (
                            <>
                              <dt className="font-medium">
                                {intl.formatMessage({
                                  id: "workspaceSidebar.sshConnectionAlias",
                                })}
                              </dt>
                              <dd className="min-w-0 break-all font-mono">
                                {sshWorkspaceTooltipDetails.alias}
                              </dd>
                            </>
                          ) : null}
                          <dt className="font-medium">
                            {intl.formatMessage({
                              id: "workspaceSidebar.sshConnectionHost",
                            })}
                          </dt>
                          <dd className="min-w-0 break-all font-mono">
                            {sshWorkspaceTooltipDetails.hostLabel}
                          </dd>
                          <dt className="font-medium">
                            {intl.formatMessage({
                              id: "workspaceSidebar.sshConnectionPath",
                            })}
                          </dt>
                          <dd className="min-w-0 break-all font-mono">
                            {sshWorkspaceTooltipDetails.workspacePath}
                          </dd>
                        </dl>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                ) : (
                  workspaceLabelContent
                )}

                <div className="flex shrink-0 items-center gap-2">
                  {!zaicodeCompactRow ? <ZaicodeTestsIndicator project count={zaicodeTestsCount} commands={zaicodeTestActivities.flatMap((activity) => activity.commands).slice(0, 3)} /> : null}
                  {/* {isRemoteWorkspace && isReconnectPending ? (
                    <ReconnectingRemoteWorkspaceLogTooltip
                      logs={reconnectRuntimeLogs}
                    />
                  ) : null} */}
                  <div
                    className={cn(
                      "flex shrink-0 items-center",
                      zaicodeCompactRow ? "gap-px justify-end" : "gap-1",
                    )}
                    data-zaicode-row-zone={
                      zaicodeHoverZone
                        ? "hover"
                        : zaicodeCompactRow
                          ? shouldMountWorkspaceRowActions
                            ? "actions"
                            : "status"
                          : undefined
                    }
                  >
                    {/* T-620 (SRC-457): the Director indicator is the operator's only
                        click-through to a live audit, so it must survive row hover.
                        It sits OUTSIDE the hideable status zone and keeps its width,
                        which is why the row geometry does not shift. */}
                    {zaicodeCompactRow && zaicodeDirectorWatching && (!zaicodeProjectOff || zaicodeDirectorWatching.kind === "AUDITING") ? (
                      <span className="flex shrink-0" data-zaicode-director-persistent="1">
                        <ZaicodeAuditProgressChip
                          progress={null}
                          running={false}
                          projectOff={false}
                          showMarks={false}
                          watching={zaicodeDirectorWatching}
                          workspaceKey={zaicodeSlotKey}
                          workspacePath={tab.workspacePath}
                        />
                      </span>
                    ) : null}
                    {zaicodeCompactRow && (zaicodeHoverZone || !shouldMountWorkspaceRowActions) ? (
                      // T-630: bounded status zone. The badges (timer text, STALL,
                      // BG, waiting) are shortcuts; the tooltips carry the full
                      // fact, so the zone clips instead of pushing the row out.
                      <span className={cn("flex min-w-0 max-w-[84px] overflow-hidden", zoneStatusClass)}>{zaicodeRowStatus}</span>
                    ) : null}
                    {mountRowActions ? (
                      <DropdownMenu
                        open={workspaceActionMenuOpen}
                        onOpenChange={setWorkspaceActionMenuOpen}
                      >
                        <ControlHintTooltip title={intl.formatMessage({ id: "common.more" })}>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size={zaicodeCompactRow ? "icon-xs" : "icon-sm"}
                              className={cn(
                                "shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                                zaicodeCompactRow && "order-last",
                                zoneActionClass,
                              )}
                              onMouseDown={handleActionMouseDown}
                              aria-label={intl.formatMessage({ id: "common.more" })}
                            >
                              <Ellipsis className="h-3.5 w-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                        </ControlHintTooltip>
                        <DropdownMenuContent align="end" onClick={handleActionMenuClick}>
                          {isZaicodeProductMode() ? (
                            <>
                              <DropdownMenuItem
                                data-zaicode-pin-menu={projectOrganizationId}
                                onSelect={() => toggleProjectPin()}
                              >
                                <Pin className="h-3.5 w-3.5" />
                                {fmt(projectPinned ? "zaicode.projectRow.unpin" : "zaicode.projectRow.pin")}
                              </DropdownMenuItem>
                              <DropdownMenuSub>
                                <DropdownMenuSubTrigger
                                  title={fmt("zaicode.projectRow.moveToFolderHint")}
                                >
                                  <FolderInput className="h-3.5 w-3.5" />
                                  {fmt("zaicode.projectRow.moveToFolder")}
                                </DropdownMenuSubTrigger>
                                <DropdownMenuSubContent>
                                  <ZaicodeProjectMoveMenu
                                    projectId={projectOrganizationId}
                                    folderId={projectFolderId}
                                  />
                                </DropdownMenuSubContent>
                              </DropdownMenuSub>
                              <DropdownMenuSeparator />
                            </>
                          ) : null}
                          {zaicodeCompactRow ? (
                            <>
                              <DropdownMenuItem
                                disabled={Boolean(readOnlyReason)}
                                onSelect={() => {
                                  if (!readOnlyReason)
                                    onStartDraftInWorkspace(
                                      tab.workspacePath,
                                      tab.workspaceIdentity,
                                    );
                                }}
                              >
                                <MessageCirclePlus className="h-3.5 w-3.5" />
                                {fmt("zaicode.projectRail.newSession")}
                              </DropdownMenuItem>
                              {showFileTreeAction ? (
                                <DropdownMenuItem
                                  disabled={Boolean(readOnlyReason)}
                                  onSelect={() =>
                                    onOpenFileTree?.({
                                      workspacePath: tab.workspacePath,
                                      workspaceName: tab.label,
                                      workspaceIdentity: tab.workspaceIdentity,
                                      workspaceRemoteSessionId: tab.remoteSessionId,
                                    })
                                  }
                                >
                                  <ListTree className="h-3.5 w-3.5" />
                                  {fmt("sidePane.openFile.category")}
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuItem
                                onSelect={() => void toggleZaicodeProjectDisabled(zaicodeSlotKey)}
                                title={fmt("zaicode.projectRow.switchHint")}
                              >
                                <Power className="h-3.5 w-3.5" />
                                {fmt(zaicodeProjectOff ? "zaicode.projectRow.switchOn" : "zaicode.projectRow.switchOff")}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onSelect={openZaicodeAuditsHere}
                                title={fmt("zaicode.projectRow.auditHint")}
                              >
                                <ListChecks className="h-3.5 w-3.5" />
                                {fmt("zaicode.projectRow.audit")}
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                            </>
                          ) : null}
                          <RemoteSyncMenuItems
                            canSyncSkills={showRemoteSkillSyncAction}
                            canSyncMcp={showRemoteSkillSyncAction}
                            canSyncPlugins={showRemoteSkillSyncAction}
                            stopMouseDownPropagation
                            onOpenSkillSync={() => setRemoteSkillSyncOpen(true)}
                            onOpenMcpSync={() => setRemoteMcpSyncOpen(true)}
                            onOpenPluginSync={() => setRemotePluginSyncOpen(true)}
                          />
                          {isZaicodeProductMode() && !tab.workspaceIdentity?.trim() ? (
                            <ZaicodeProjectEngineMenuItems projectPath={tab.workspacePath} />
                          ) : null}
                          {isZaicodeProductMode() && !readOnlyReason ? (
                            <ZaicodeSaipenSwitchMenuItems
                              workspacePath={tab.workspacePath}
                              workspaceIdentity={tab.workspaceIdentity}
                            />
                          ) : null}
                          {isZaicodeProductMode() ? (
                            <>
                              <DropdownMenuLabel
                                className="text-ui-xs text-foreground-subtle"
                                title={fmt("zaicode.projectRow.slotHint", { slot: zaicodeNextCtrlClickSlot })}
                              >
                                {fmt("zaicode.projectRow.slot", { slot: zaicodeSlotGroup })}
                              </DropdownMenuLabel>
                              <DropdownMenuRadioGroup
                                value={zaicodeSlotGroup}
                                onValueChange={(value) =>
                                  setZaicodeSlotGroup(zaicodeSlotKey, value as ZaicodeSlotGroup)
                                }
                                className="grid grid-cols-3 gap-0.5 px-1 pb-1"
                                data-zaicode-slot-picker
                              >
                                {ZAICODE_SLOT_GROUPS.map((group) => (
                                  <DropdownMenuRadioItem
                                    key={group}
                                    value={group}
                                    className="min-h-6 justify-center border border-border px-1 py-0.5 text-ui-xs data-[state=checked]:border-[var(--zaicode-highlight,var(--color-border-hover))] data-[state=checked]:bg-selected [&>[data-slot=dropdown-menu-radio-item-indicator]]:hidden"
                                  >
                                    {group}
                                  </DropdownMenuRadioItem>
                                ))}
                              </DropdownMenuRadioGroup>
                              <DropdownMenuSeparator />
                            </>
                          ) : null}
                          {isZaicodeProductMode() && !readOnlyReason ? (
                            <DropdownMenuItem
                              onMouseDown={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                              }}
                              onSelect={() => void handleArchiveAllTasks()}
                              title={fmt("zaicode.projectRow.archiveAllHint")}
                            >
                              <Archive className="h-3.5 w-3.5" />
                              {fmt("zaicode.projectRow.archiveAll")}
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            data-testid={testId(TID_WORKSPACE_CLOSE, tab.workspacePath)}
                            onMouseDown={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                            }}
                            onSelect={(event) => {
                              event.preventDefault();
                              void handleRemoveWorkspace();
                            }}
                          >
                            <XIcon className="h-3.5 w-3.5" />
                            {intl.formatMessage({
                              id: "workspaceSidebar.remove",
                            })}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : null}
                    {shouldMountWorkspaceRowActions && showFileTreeAction && !zaicodeCompactRow ? (
                      <span className="shrink-0">
                        {/* Project 文件树入口以前单独覆盖 hover:bg-surface-hover，
                            与 Pinned / Grouped 的 bg-hover 不一致；三种入口统一复用同一 action。 */}
                        <TaskRowActionButton
                          // 该按钮默认继承 ghost 的主前景色，导致同组的三个图标明暗不一致。
                          className="text-foreground-subtle hover:text-foreground"
                          label={intl.formatMessage({
                            id: "workspaceSidebar.showFileTree",
                          })}
                          onClick={handleOpenWorkspaceFileTree}
                          showTooltip
                          disabledReason={readOnlyReason}
                          testId={testId(TID_WORKSPACE_FILE_TREE_BUTTON, tab.workspacePath)}
                        >
                          <ListTree className="h-3.5 w-3.5" />
                        </TaskRowActionButton>
                      </span>
                    ) : null}
                    {showRemoteConnectionErrorNotice ? (
                      remoteWorkspaceError ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div
                                className="flex size-6 shrink-0 items-center justify-center !text-warning cursor-help"
                                aria-label={intl.formatMessage({
                                  id: "workspaceSidebar.notConnected",
                                })}
                              >
                                <InfoIcon className="h-3.5 w-3.5" />
                              </div>
                            </TooltipTrigger>
                            <TooltipContent
                              side="top"
                              align="center"
                              sideOffset={4}
                              className="w-72 max-w-72 items-center gap-2 p-2.5"
                            >
                              {/*
                               * 远端连接失败 tooltip 之前拆成“标题 + 内层卡片”两段结构，
                               * 在 sidebar 这种高密度区域里会显得层级过多，像一个迷你弹窗，不够轻。
                               * 这里收敛回普通 tooltip 语义：一层浮层里直接放错误正文和复制按钮，
                               * 保留可读性与复制能力，同时避免视觉上过度设计。
                               */}
                              <pre className="max-h-32 min-w-0 flex-1 overflow-auto text-ui-sm/relaxed whitespace-pre-wrap break-words font-mono text-tooltip-foreground">
                                {remoteWorkspaceError}
                              </pre>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-md"
                                className="mt-0.5 size-6 shrink-0 text-tooltip-foreground/80 hover:bg-tooltip-tag hover:text-tooltip-foreground"
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  handleCopyRemoteWorkspaceError();
                                }}
                                title={intl.formatMessage({
                                  id: isRemoteErrorCopied
                                    ? "chat.toolCall.copyError.copied"
                                    : "chat.toolCall.copyError",
                                })}
                                aria-label={intl.formatMessage({
                                  id: isRemoteErrorCopied
                                    ? "chat.toolCall.copyError.copied"
                                    : "chat.toolCall.copyError",
                                })}
                              >
                                {isRemoteErrorCopied ? (
                                  <CheckIcon className="size-3" />
                                ) : (
                                  <CopyIcon className="size-3" />
                                )}
                              </Button>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : (
                        <ControlHintTooltip
                          title={intl.formatMessage({
                            id: "workspaceSidebar.notConnected",
                          })}
                        >
                          <div
                            className="flex size-6 shrink-0 items-center justify-center !text-warning"
                            aria-label={intl.formatMessage({
                              id: "workspaceSidebar.notConnected",
                            })}
                          >
                            <InfoIcon className="h-3.5 w-3.5" />
                          </div>
                        </ControlHintTooltip>
                      )
                    ) : null}
                    {showReconnectAction ? (
                      isReconnectPending ? (
                        <ReconnectingRemoteWorkspaceLogTooltip logs={reconnectRuntimeLogs}>
                          {/* SSH workspace 重连中时，右侧原本只有 spinning 图标，
                              用户无法在聊天页任务列表里确认连接卡在哪一步。这里复用 SSH dialog 的连接日志 tooltip，
                              保持行内布局稳定，同时把诊断信息放到 hover 浮层里。 */}
                          <div
                            role="status"
                            className={cn(
                              buttonVariants({ variant: "ghost", size: "icon-sm" }),
                              "shrink-0 text-foreground opacity-100 hover:bg-surface-hover hover:text-foreground",
                            )}
                            onMouseDown={handleActionMouseDown}
                            aria-label={intl.formatMessage({
                              id: "workspaceSidebar.connecting",
                            })}
                          >
                            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                          </div>
                        </ReconnectingRemoteWorkspaceLogTooltip>
                      ) : (
                        <ControlHintTooltip
                          title={intl.formatMessage({
                            id: "workspaceSidebar.reconnect",
                          })}
                          side="right"
                          align="center"
                        >
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="shrink-0 text-foreground opacity-100 hover:bg-surface-hover hover:text-foreground disabled:opacity-100"
                            onMouseDown={handleActionMouseDown}
                            onClick={handleReconnectRemoteWorkspace}
                            aria-label={intl.formatMessage({
                              id: "workspaceSidebar.reconnect",
                            })}
                          >
                            <RefreshCwIcon className="h-3.5 w-3.5" />
                          </Button>
                        </ControlHintTooltip>
                      )
                    ) : shouldMountWorkspaceRowActions && !zaicodeCompactRow ? (
                      <ControlHintTooltip
                        title={readOnlyReason ?? intl.formatMessage({ id: "taskList.newThread" })}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                          onMouseDown={handleActionMouseDown}
                          onClick={handleCreateThreadClick}
                          disabled={Boolean(readOnlyReason)}
                          aria-label={intl.formatMessage({
                            id: "taskList.newThread",
                          })}
                        >
                          <MessageCirclePlus className="h-3.5 w-3.5" />
                        </Button>
                      </ControlHintTooltip>
                    ) : null}
                    {mountRowActions && isZaicodeProductMode() ? (
                      <ZaicodeProjectPinButton
                        projectId={projectOrganizationId}
                        pinned={projectPinned}
                      />
                    ) : null}
                    {mountRowActions && isZaicodeProductMode() ? (
                      <ControlHintTooltip
                        title={
                          zaicodeMainListed
                            ? fmt("zaicode.projectRow.mainOnHint", { title: zaicodeMainListed.title || "MAIN" })
                            : fmt("zaicode.projectRow.mainOffHint")
                        }
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size={zaicodeCompactRow ? "icon-xs" : "icon-sm"}
                          className={cn(
                            "shrink-0 hover:bg-surface-hover hover:text-foreground",
                            zaicodeMainListed
                              ? "text-[var(--zaicode-highlight,var(--color-warning))]"
                              : "text-foreground-subtle",
                            zoneActionClass,
                          )}
                          onMouseDown={handleActionMouseDown}
                          onClick={handleZaicodeMainClick}
                          aria-pressed={Boolean(zaicodeMainListed)}
                          aria-label={
                            fmt(zaicodeMainListed ? "zaicode.projectRow.mainOnAria" : "zaicode.projectRow.mainOffAria")
                          }
                          data-zaicode-main-button={zaicodeMainListed ? "on" : "off"}
                        >
                          <span className="text-ui-sm leading-none">{zaicodeMainListed ? "◆" : "◇"}</span>
                        </Button>
                      </ControlHintTooltip>
                    ) : null}
                    {mountRowActions && isZaicodeProductMode() && !readOnlyReason ? (
                      <ControlHintTooltip
                        title={fmt("zaicode.projectRow.startHint", { command: ZAICODE_SAIPEN_CONTINUE_COMMAND })}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size={zaicodeCompactRow ? "icon-xs" : "icon-sm"}
                          className={cn(
                            "shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                            zoneActionClass,
                          )}
                          onMouseDown={handleActionMouseDown}
                          onClick={handleStartSaipenClick}
                          aria-label={fmt("zaicode.projectRow.startAria", { command: ZAICODE_SAIPEN_CONTINUE_COMMAND })}
                        >
                          <Play className="h-3.5 w-3.5" />
                        </Button>
                      </ControlHintTooltip>
                    ) : null}
                  </div>
                </div>
                {isZaicodeProductMode() && zaicodeMainTask ? (
                  // SRC-081: in the MAIN view the row IS the MAIN session, so its own TODO meter has no
                  // row of its own to sit under. It runs along the top edge, opposite the board strip.
                  <span
                    className="pointer-events-none absolute left-2.5 top-0"
                    style={{
                      width: "var(--zaicode-list-label-width, 112px)",
                      maxWidth: "calc(100% - 20px)",
                    }}
                    data-zaicode-main-todo-meter={zaicodeMainTask.taskId}
                  >
                    <ZaicodeTodoMiniGauge
                      sessionId={zaicodeMainTask.taskId}
                      {...(getTaskListRowActivity(zaicodeMainTask)
                        ? { liveItems: getTaskListRowActivity(zaicodeMainTask)?.todos ?? EMPTY_MAIN_TODO_ITEMS }
                        : {})}
                    />
                  </span>
                ) : null}
                {isZaicodeProductMode() && boardShares ? (
                  // SAIPEN board strip, filled from the right edge: BLOCKED red, waiting for a person orange, TODO yellow, DONE green.
                  <span
                    className="pointer-events-none absolute bottom-0 left-2.5 flex h-[3px] flex-row-reverse"
                    style={{
                      width: "var(--zaicode-list-label-width, 112px)",
                      maxWidth: "calc(100% - 20px)",
                    }}
                    data-zaicode-board-strip
                  >
                    <span
                      style={{
                        width: `${boardShares.blocked * 100}%`,
                        background: "var(--color-destructive)",
                      }}
                      data-zaicode-board-blocked
                    />
                    <span
                      style={{
                        width: `${boardShares.human * 100}%`,
                        background: ZAICODE_WAITING_COLOR,
                      }}
                      data-zaicode-board-human
                    />
                    <span
                      style={{
                        width: `${boardShares.todo * 100}%`,
                        background: "var(--color-warning)",
                      }}
                    />
                    <span
                      style={{
                        width: `${boardShares.done * 100}%`,
                        background: "var(--color-success)",
                      }}
                    />
                  </span>
                ) : isZaicodeProductMode() && zaicodeSaipen && zaicodeRuntime?.color ? (
                  <span
                    className="pointer-events-none absolute bottom-0 left-2.5 h-[3px]"
                    style={{
                      width: "var(--zaicode-list-label-width, 112px)",
                      maxWidth: "calc(100% - 20px)",
                      backgroundColor: zaicodeRuntime.color,
                    }}
                  />
                ) : null}
              </div>
            </CollapsibleTrigger>
          </div>
        </BorderBeam>

        <CollapsibleContent animationEnabled={revealArmed}>
          <TaskList
            workspacePath={tab.workspacePath}
            remoteSessionId={tab.remoteSessionId}
            workspaceIdentity={tab.workspaceIdentity}
            tasks={zaicodeListedTasks}
            pinnedTasks={EMPTY_PINNED_TASKS}
            activeTaskId={isActiveWorkspace ? activeTaskId : null}
            onSelectTask={handleSelectTask}
            showCreateButton={false}
            showFooter={false}
            loading={taskListLoading}
            suppressLoadingHint
            hasMore={taskListHasMore}
            onShowMore={onShowMoreTasks}
            onRenameTask={handleRenameTask}
            onSetTaskPinned={handleSetTaskPinned}
            onArchiveTask={handleArchiveTask}
            onSetTaskUnread={handleSetTaskUnread}
            mainSessionId={isZaicodeProductMode() ? zaicodeMainSessionId : null}
            {...(isZaicodeProductMode() ? { onContinueTask: handleContinueTask } : {})}
            {...(isZaicodeProductMode() ? { onArchiveAllTasks: handleArchiveAllTasks } : {})}
            readOnlyReason={readOnlyReason}
          />
        </CollapsibleContent>
      </Collapsible>
      <RemoteSyncDialogs
        canSyncSkills={showRemoteSkillSyncAction}
        canSyncMcp={showRemoteSkillSyncAction}
        canSyncPlugins={showRemoteSkillSyncAction}
        skillOpen={remoteSkillSyncOpen}
        mcpOpen={remoteMcpSyncOpen}
        pluginOpen={remotePluginSyncOpen}
        onSkillOpenChange={setRemoteSkillSyncOpen}
        onMcpOpenChange={setRemoteMcpSyncOpen}
        onPluginOpenChange={setRemotePluginSyncOpen}
        localSkillSyncService={baseServices.skillSyncService}
        remoteSkillSyncService={services.skillSyncService}
        localMcpSyncService={baseServices.mcpSyncService}
        remoteMcpSyncService={services.mcpSyncService}
        localPluginSyncService={baseServices.pluginSyncService}
        remotePluginSyncService={services.pluginSyncService}
        localZCodeAgentService={baseServices.zcodeAgentService}
        remoteZCodeAgentService={services.zcodeAgentService}
        remoteTarget={tab.remoteTarget}
        skillWorkspacePath={tab.workspacePath}
        mcpWorkspacePath={tab.workspacePath}
        pluginWorkspacePath={tab.workspacePath}
        pluginLocalWorkspacePath={tab.localWorkspacePath}
        mcpLocalWorkspacePath={tab.localWorkspacePath}
        workspaceIdentity={tab.workspaceIdentity}
        onSkillsSynced={async () => {
          await invalidateDeferredDraftSessionForSkillChange({
            zcodeSessionService: services.zcodeSessionService,
            workspacePath: tab.workspacePath,
            workspaceIdentity: tab.workspaceIdentity,
            reason: "sidebar-remote-skill-sync",
          });
          await refreshSharedSkillStoreForWorkspace({
            workspacePath: tab.workspacePath,
            workspaceIdentity: tab.workspaceIdentity,
            skillsService: services.skillsService,
          });
        }}
        onMcpSynced={async () => {
          await useMcpStore
            .getState()
            .ensureLoadedForWorkspace(
              tab.workspacePath,
              services.mcpSyncService,
              tab.workspaceIdentity,
            );
        }}
        onPluginsSynced={async () => {
          await refreshWorkspacePluginCapabilitiesAfterRemoteSync({
            commandsService: services.commandsService,
            mcpSyncService: services.mcpSyncService,
            reason: "sidebar-remote-plugin-sync",
            skillsService: services.skillsService,
            workspaceIdentity: tab.workspaceIdentity,
            workspacePath: tab.workspacePath,
            zcodeAgentService: services.zcodeAgentService,
            zcodeSessionService: services.zcodeSessionService,
          });
        }}
      />
    </li>
  );
});
WorkspaceSidebarItem.displayName = "WorkspaceSidebarItem";
