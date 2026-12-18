/* eslint-disable max-lines -- 归档视图开关沿用现有 sidebar 结构，先保持同文件收口。 */
import { useZaicodeProjectResourceConsumer } from "@/zaicode/zaicodeProjectResourceStore.js";
import { ZAICODE_RESOURCE_REFRESH_MS } from "@/zaicode/zaicodeSidebarPrefs.js";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  type CSSProperties,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  ZaicodeNewFolderButton,
  ZaicodeProjectFolderHeader,
} from "@/zaicode/ZaicodeProjectFolderParts.js";
import { resolveProjectId, useZaicodeProjectFolders } from "@/zaicode/zaicodeProjectFolders.js";
import {
  buildProjectOrganizationView,
  isFolderHidingRows,
  orderSectionTabs,
} from "@/zaicode/zaicodeProjectOrganization.js";
import {
  Archive,
  Blocks,
  CalendarClock,
  Clock3,
  Cloud,
  Folder,
  FolderOpen,
  Hash,
  ListFilter,
  Maximize2,
  MessageCircleCheck,
  MessageCirclePlus,
  Minimize2,
  Plus,
  Search,
  X,
} from "lucide-react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { Locale, RemoteTarget, UserInfo, ZCodeTaskMeta } from "@zcode/shared";
import { isLocale, isZaicodeProductMode, resolveWorkspaceKey } from "@zcode/shared";
import {
  TID_CONVERSATION_NEW_TASK,
  TID_CONVERSATION_SECTION,
  TID_AUTOMATIONS_OPEN,
  TID_PROJECT_ADD,
  TID_PROJECT_SECTION,
  TID_SIDEBAR,
  TID_WORKSPACE_LIST,
} from "@zcode/shared";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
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
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeIcon } from "@/zaicode/zaicodeIconSlots.js";
import { ZaicodeEngineBlock, ZaicodeProjectViewMenu } from "@/zaicode/ZaicodeSidebarBlocks.js";
import {
  ZAICODE_LIVE_RUN_RECONCILE_MS,
  reconcileZaicodeLiveRuns,
  useZaicodeLiveRuns,
  zaicodeLiveRunIdsIn,
} from "@/zaicode/zaicodeLiveRuns.js";
import { useZaicodeArchiveUndoShortcut } from "@/zaicode/zaicodeArchiveUndo.js";
import {
  advanceZaicodeLiveEpisodes,
  isZaicodeProjectLiveNow,
  orderZaicodeProjectSections,
  projectLiveOf,
  runningSessionsOf,
  selectReconcileRows,
  unionCommittedAndLiveSessionRows,
  waitingSessionsOf,
  slotGroupOf,
  useZaicodeRunningSessions,
  useZaicodeSidebarPrefs,
  type ZaicodeProjectLive,
  type ZaicodeProjectSectionGroup,
  type ZaicodeRunningSession,
} from "@/zaicode/zaicodeSidebarPrefs.js";
import { useZaicodeSessionNav, type ZaicodeSessionRef } from "@/zaicode/zaicodeSessionNav.js";
import { ZaicodeSidebarNavBlock } from "@/zaicode/ZaicodeSidebarNavBlock.js";
import { useZaicodeGatedNow } from "@/zaicode/zaicodeNowGate.js";
import { ZaicodeMainBulkAssignMenu } from "@/zaicode/ZaicodeMainBulkAssignMenu.js";
import { ZaicodeSidebarWorkers } from "@/zaicode/ZaicodeSidebarWorkers.js";
import { ZaicodeSessionActionStrip } from "@/zaicode/ZaicodeSessionActionStrip.js";
import {
  useZaicodeSessionBriefs,
  zaicodeSessionBriefOf,
  type ZaicodeSessionBrief,
} from "@/zaicode/zaicodeContinue.js";
import {
  ZaicodeSlotDropPanel,
  createZaicodeSlotDropCollision,
  readZaicodeSlotDropTarget,
  useZaicodeSlotDropArming,
} from "@/zaicode/ZaicodeSlotDrop.js";
import {
  ZaicodeLiveToggle,
  ZaicodeSlotGroupHeader,
  ZaicodeSlotsToggle,
} from "@/zaicode/ZaicodeSidebarSectionSettings.js";
import { ZaicodeClearAllSessionsButton } from "@/zaicode/ZaicodeClearAllSessionsButton.js";
import { ZaicodeOverflowRow, type ZaicodeOverflowItem } from "@/zaicode/ZaicodeOverflowRow.js";
import { useZaicodeTodoProgress } from "@/zaicode/zaicodeTodoProgress.js";
import { logger } from "@/logger.js";
import { NewTaskButtonGroup } from "@/NewTaskButtonGroup.js";
import { selectWorkspaceZCodeState, useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useZCodeStore } from "@/store/StoreProvider.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceReadOnly, isWorkspaceTab, type WorkspaceTabState } from "@/store/tabStore.js";
import { useWorkspaceTaskLists } from "@/hooks/useWorkspaceTaskLists.js";
import {
  persistSidebarTaskPreferences,
  readSidebarTaskPreferences,
  type SidebarTaskOrganizeBy,
  type SidebarTaskSortBy,
} from "@/lib/sidebarTaskPreferences.js";
import {
  persistSidebarPurposeSectionPreferences,
  readSidebarPurposeSectionPreferences,
  reorderSidebarPurposeSections,
} from "@/lib/sidebarPurposeSectionPreferences.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";

import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import {
  increaseWorkspaceTaskVisibleLimit,
  resolveVisibleWorkspaceTaskKeys,
  retainWorkspaceTaskVisibleLimits,
  WORKSPACE_TASK_PAGE_SIZE,
  type WorkspaceTaskVisibleLimitByKey,
} from "@/lib/workspaceTaskPagination.js";
import { partitionWorkspaceTabsByPurpose } from "@/lib/workspacePurpose.js";
import {
  areAllGroupedTaskGroupsExpanded,
  pruneCollapsedGroupedTaskGroupIds,
} from "@/workspace-grouped-tasks/shared.js";
import {
  persistGroupedTaskCollapsedGroupIds,
  readGroupedTaskCollapsedGroupIds,
} from "@/lib/groupedTaskExpansionPreference.js";
import type { Theme } from "@/useTheme.js";
import type { RemoteConnectionLogEntry } from "@/hooks/useRemoteConnectionLogs.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { WorkspaceFileTree } from "@/WorkspaceFileTree.js";
import { WorkspaceArchivedTasksFlatSection } from "@/WorkspaceArchivedTasksFlatSection.js";
import { WorkspaceSidebarFooter } from "@/WorkspaceSidebarFooter.js";
import { WorkspacePinnedTasksSection } from "@/WorkspacePinnedTasksSection.js";
import { WorkspaceTimelineTasksSection } from "@/WorkspaceTimelineTasksSection.js";
import { WorkspaceGroupedTasksSection } from "@/WorkspaceGroupedTasksSection.js";
import { StickyGroupHeaderSlot } from "@/workspace-grouped-tasks/sticky-group-header-slot.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import {
  SortableWorkspaceSidebarItem,
  restrictVerticalDragWithinContainer,
} from "./SortableWorkspaceSidebar.js";
import {
  resolveSidebarTaskGroupTogglePresentation,
  type SidebarTaskGroupTogglePresentation,
} from "@/WorkspaceSidebar/taskGroupTogglePresentation.js";
import { WorkspacePurposeSection } from "@/WorkspaceSidebar/WorkspacePurposeSection.js";
import { cn } from "@/components/lib/utils.js";
import { useCodingPlanUpgradeDialog } from "@/settings/CodingPlanUpgradeDialogProvider.js";
import {
  resolveWorkspaceDragGlobalIndices,
  resolveWorkspaceDragExpanded,
  workspaceVerticalListSortingStrategy,
} from "@/lib/workspaceSidebarDrag.js";
import { createPortal } from "react-dom";
import { playZaicodeSound } from "@/zaicode/zaicodeSoundBus.js";

function WorkspaceNewTaskTooltip({
  children,
  disabledReason,
}: {
  children: ReactNode;
  disabledReason?: string;
}) {
  // 正常状态下按钮已带“新建任务”文案和快捷键，再挂 tooltip 只是重复；仅禁用时才解释原因。
  if (!disabledReason) return children;
  return (
    <ControlHintTooltip title={disabledReason}>
      <div>{children}</div>
    </ControlHintTooltip>
  );
}
export { applyWorkspaceTriggerSelection } from "@/WorkspaceSidebar/workspaceSidebarSelection.js";
export { WorkspaceSidebarCollapsedRail } from "@/WorkspaceSidebar/WorkspaceSidebarCollapsedRail.js";

type TaskOrganizeBy = SidebarTaskOrganizeBy;
type TaskSortBy = SidebarTaskSortBy;
type PrimaryTaskMode = "workspace" | "grouped" | "main";
type SidebarTaskViewMode = "grouped" | "workspace" | "timeline" | "archived";

interface SidebarFileTreeTarget {
  workspacePath: string;
  workspaceName: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  revealPath?: string;
  temporaryExternalDirectory?: boolean;
}

// 流式 task 事件会让 sidebar 父级频繁刷新；缺任务分组时如果传新的 []
// 会让 memo 的 workspace 行误判 taskItems 变化，穿透到 TaskList/TaskListItem 重渲染。
const EMPTY_WORKSPACE_TASK_ITEMS: ZCodeTaskMeta[] = [];
// WorkspaceSidebar 是 memo 组件，默认参数里的 {} 每次调用都会创建新引用；
// 缺省远程重连日志时必须复用同一个对象，避免浅比较被默认值打穿。
const EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY: Record<
  string,
  RemoteConnectionLogEntry[]
> = {};

function WorkspaceDragOverlay({ tab, width }: { tab: WorkspaceTabState; width: number | null }) {
  const isRemote = Boolean(tab.remoteSessionId || tab.remoteTarget || tab.workspaceIdentity);
  return (
    <div
      data-testid="workspace-drag-overlay"
      className="pointer-events-none flex cursor-grabbing items-center rounded-lg border border-border bg-background text-ui-base text-foreground shadow-lg h-8 px-2.5 gap-2 [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0"
      style={width ? { width } : undefined}
    >
      {/* 项目列表图标位于 Button 内，运行态会被按钮 SVG 规则收敛为 14px；
          overlay 脱离 Button 后不再继承该规则，因此显式使用相同尺寸，避免 preview 图标放大。 */}
      {isRemote ? (
        <Cloud className="size-3.5 shrink-0 text-foreground-subtle" />
      ) : (
        <Folder className="size-3.5 shrink-0 text-foreground-subtle" />
      )}
      <span className="min-w-0 flex-1 truncate px-1">{tab.label}</span>
    </div>
  );
}

export interface SidebarFileTreeOpenRequest {
  id: number;
  target: SidebarFileTreeTarget;
}

function resolveSidebarTaskViewMode(params: {
  showArchivedTasks: boolean;
  taskOrganizeBy: TaskOrganizeBy;
}): SidebarTaskViewMode {
  if (params.showArchivedTasks) {
    return "archived";
  }
  if (params.taskOrganizeBy === "chronological") {
    return "timeline";
  }
  if (params.taskOrganizeBy === "grouped") {
    return "grouped";
  }
  return "workspace";
}

export const WorkspaceSidebar = memo(function WorkspaceSidebarComponent({
  workspacePath,
  workspaceRemoteSessionId,
  activePreviewPath,
  onSelectTask,
  onStartDraftInWorkspace,
  onOpenCodeViewer,
  onOpenBrowserUrl,
  fileTreeOpenRequest,
  onCreateTask,
  onCreateConversationTask,
  onOpenFolderFromWorkspaceMenu,
  onOpenRemoteWorkspace,
  theme,
  onConnectRemote: _onConnectRemote,
  onSelectRemoteProject: _onSelectRemoteProject,
  onCancelRemoteProject: _onCancelRemoteProject,
  onReconnectRemoteWorkspace,
  onLogout,
  onLogin,
  user,
  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey = EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY,
  isDesktop = false,
  isMacDesktop: _isMacDesktop = false,
  isWindowsDesktop = false,
  isSidebarVisible: _isSidebarVisible = true,
  onToggleSidebar: _onToggleSidebar,
  toggleSidebarShortcutLabel: _toggleSidebarShortcutLabel,
  canGoBack: _canGoBack = false,
  canGoForward: _canGoForward = false,
  onGoBack: _onGoBack,
  onGoForward: _onGoForward,
  goBackShortcutLabel: _goBackShortcutLabel,
  goForwardShortcutLabel: _goForwardShortcutLabel,
  onOpenCommandCenter,
  onOpenAutomations,
  onOpenPluginStore,
  onOpenZaicode,
  automationsActive = false,
  pluginStoreActive = false,
  zaicodeActive = false,
  onFileTreeOpenChange,
}: {
  workspacePath: string;
  workspaceRemoteSessionId?: string;
  activePreviewPath?: string | null;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
    targetRemoteSessionId?: string,
    expectedUnreadAt?: number,
  ) => void;
  onStartDraftInWorkspace: (targetWorkspacePath: string, targetWorkspaceIdentity?: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenBrowserUrl?: (url: string) => void;
  fileTreeOpenRequest?: SidebarFileTreeOpenRequest | null;
  onCreateTask: (request?: CreateTaskRequest) => void;
  onCreateConversationTask: () => void;
  onOpenFolderFromWorkspaceMenu: () => void;
  onOpenRemoteWorkspace?: () => void;
  theme: Theme;
  onConnectRemote: (options: RemoteTarget, requestId?: string) => Promise<string>;
  onSelectRemoteProject: (
    sessionId: string,
    path: string,
    localWorkspacePath?: string,
  ) => Promise<void>;
  onCancelRemoteProject: (sessionId: string) => Promise<void>;
  onReconnectRemoteWorkspace: (workspaceKey: string) => Promise<void>;
  onLogout?: () => void;
  onLogin?: () => void;
  user?: UserInfo | null;
  reconnectingRemoteWorkspaceKeys: string[];
  remoteWorkspaceErrorByWorkspaceKey: Record<string, string>;
  reconnectingRemoteWorkspaceLogsByWorkspaceKey?: Record<string, RemoteConnectionLogEntry[]>;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  isWindowsDesktop?: boolean;
  isSidebarVisible?: boolean;
  onToggleSidebar?: () => void;
  toggleSidebarShortcutLabel?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  goBackShortcutLabel?: string;
  goForwardShortcutLabel?: string;
  onOpenCommandCenter: () => void;
  onOpenAutomations?: () => void;
  onOpenPluginStore?: () => void;
  onOpenZaicode?: () => void;
  automationsActive?: boolean;
  pluginStoreActive?: boolean;
  zaicodeActive?: boolean;
  onFileTreeOpenChange?: (open: boolean) => void;
}) {
  const { intl, localePreference, setLocalePreference } = useZCodeIntl();
  const handleTaskRowSelect = useCallback(
    (
      targetWorkspacePath: string,
      taskId: string,
      targetWorkspaceIdentity?: string,
      expectedUnreadAt?: number,
    ) => {
      // Shell 第四个参数是远程 session 路由，任务行的 unreadAt 不能复用该位置。
      // Sidebar 行选择显式留空 remoteSessionId，再把用户看到的未读版本传给已读事务。
      onSelectTask(
        targetWorkspacePath,
        taskId,
        targetWorkspaceIdentity,
        undefined,
        expectedUnreadAt,
      );
    },
    [onSelectTask],
  );
  const { openCodingPlanUpgrade } = useCodingPlanUpgradeDialog();
  const bumpTaskListVersion = useZCodeSessionStore((state) => state.bumpTaskListVersion);
  const workspaceIdentity = useTabStore((state) => {
    if (!state.activeTabId) {
      return undefined;
    }

    const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
    if (!activeTab || !isWorkspaceTab(activeTab) || activeTab.workspacePath !== workspacePath) {
      return undefined;
    }

    return activeTab.workspaceIdentity;
  });
  const workspaceReadOnly = useTabStore((state) =>
    isWorkspaceReadOnly(state, workspacePath, workspaceIdentity),
  );
  const workspaceReadOnlyReason = workspaceReadOnly
    ? intl.formatMessage({
        id: "workspaceSidebar.unavailableLocalDirectory",
      })
    : undefined;
  const setTheme = useZCodeStore((state) => state.setTheme);
  const commandCenterShortcutLabel = useShortcutCommandLabel("openCommandCenter");
  const tabs = useTabStore((state) => state.tabs);
  const activateTab = useTabStore((state) => state.activateTab);
  const closeTab = useTabStore((state) => state.closeTab);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const expandedWorkspacePaths = useTabStore((state) => state.expandedWorkspacePaths);
  const toggleWorkspaceExpanded = useTabStore((state) => state.toggleWorkspaceExpanded);
  const reorderWorkspaceTabs = useTabStore((state) => state.reorderWorkspaceTabs);
  const expandAllWorkspaceTabs = useTabStore((state) => state.expandAllWorkspaceTabs);
  const collapseAllWorkspaceTabs = useTabStore((state) => state.collapseAllWorkspaceTabs);

  const workspaceTabs = useMemo(() => tabs.filter(isWorkspaceTab), [tabs]);
  const { conversationWorkspaceTabs, projectWorkspaceTabs } = useMemo(
    () => partitionWorkspaceTabsByPurpose(workspaceTabs),
    [workspaceTabs],
  );
  const workspacePaths = useMemo(
    () => projectWorkspaceTabs.map((tab) => tab.workspacePath),
    [projectWorkspaceTabs],
  );
  const areAllWorkspaceGroupsExpanded = useMemo(
    () =>
      workspacePaths.length > 0 && workspacePaths.every((path) => expandedWorkspacePaths.has(path)),
    [expandedWorkspacePaths, workspacePaths],
  );
  const [showArchivedTasks, setShowArchivedTasks] = useState(false);
  const [archivedActionsContainer, setArchivedActionsContainer] = useState<HTMLDivElement | null>(
    null,
  );
  const [isFileTreeOpen, setIsFileTreeOpen] = useState(false);
  const [fileTreeTarget, setFileTreeTarget] = useState<SidebarFileTreeTarget | null>(null);
  const [groupedStickyHeader, setGroupedStickyHeader] = useState<ReactNode | null>(null);
  const [taskOrganizeBy, setTaskOrganizeBy] = useState<TaskOrganizeBy>(
    () => readSidebarTaskPreferences().organizeBy,
  );
  const [taskSortBy, setTaskSortBy] = useState<TaskSortBy>(
    () => readSidebarTaskPreferences().sortBy,
  );
  const [purposeSectionPreferences, setPurposeSectionPreferences] = useState(
    readSidebarPurposeSectionPreferences,
  );
  // ZAICODE has no foldable "Projects" section (SRC-043): an old folded preference must
  // not hide the whole project list behind a header that no longer exists.
  const projectsSectionOpen = isZaicodeProductMode() || purposeSectionPreferences.projectsExpanded;
  const [workspaceTaskOrganizeBy, setWorkspaceTaskOrganizeBy] = useState<
    Extract<TaskOrganizeBy, "project" | "chronological">
  >(() => {
    const initialOrganizeBy = readSidebarTaskPreferences().organizeBy;
    return initialOrganizeBy === "chronological" ? "chronological" : "project";
  });
  const [workspaceTaskVisibleLimitByKey, setWorkspaceTaskVisibleLimitByKey] =
    useState<WorkspaceTaskVisibleLimitByKey>({});
  const [activeWorkspaceDragId, setActiveWorkspaceDragId] = useState<string | null>(null);
  // ZAICODE: Shift held when a project drag starts (and still held 2 s later) arms slot drop.
  const [zaicodeDragShift, setZaicodeDragShift] = useState(false);
  // Project = MAIN: right-click bulk assignment. Left-click on the tab itself stays
  // a plain view switch; this only carries the menu state and the keyboard path.
  const [zaicodeMainBulkMenuOpen, setZaicodeMainBulkMenuOpen] = useState(false);
  const [zaicodeViewMenuOpen, setZaicodeViewMenuOpen] = useState(false);
  const [activeWorkspaceDragWidth, setActiveWorkspaceDragWidth] = useState<number | null>(null);
  const [groupedTaskGroupIds, setGroupedTaskGroupIds] = useState<string[]>([]);
  const [groupedTaskGroupIdsHydrated, setGroupedTaskGroupIdsHydrated] = useState(false);
  const [lastNonEmptyGroupedTaskGroupIds, setLastNonEmptyGroupedTaskGroupIds] = useState<string[]>(
    [],
  );
  const [groupedTaskGroupSnapshotHasGroups, setGroupedTaskGroupSnapshotHasGroups] = useState<
    boolean | null
  >(null);
  const [collapsedGroupedTaskGroupIds, setCollapsedGroupedTaskGroupIds] = useState<Set<string>>(
    () => readGroupedTaskCollapsedGroupIds(),
  );
  const handleProjectSectionOpenChange = useCallback((projectsExpanded: boolean) => {
    setPurposeSectionPreferences((current) => {
      if (current.projectsExpanded === projectsExpanded) {
        return current;
      }
      const next = { ...current, projectsExpanded };
      persistSidebarPurposeSectionPreferences(next);
      return next;
    });
  }, []);
  const handleConversationSectionOpenChange = useCallback((conversationsExpanded: boolean) => {
    setPurposeSectionPreferences((current) => {
      if (current.conversationsExpanded === conversationsExpanded) {
        return current;
      }
      const next = { ...current, conversationsExpanded };
      persistSidebarPurposeSectionPreferences(next);
      return next;
    });
  }, []);
  const handlePurposeSectionDragEnd = useCallback((event: DragEndEvent) => {
    if (!event.over) {
      return;
    }

    setPurposeSectionPreferences((current) => {
      const sectionOrder = reorderSidebarPurposeSections(
        current.sectionOrder,
        String(event.active.id),
        String(event.over?.id),
      );
      if (sectionOrder.every((sectionId, index) => sectionId === current.sectionOrder[index])) {
        return current;
      }

      const next = { ...current, sectionOrder };
      persistSidebarPurposeSectionPreferences(next);
      return next;
    });
  }, []);
  // T-802: state, not a ref: in the View menu the tabs mount when the menu opens, and the indicator is measured then.
  const [primaryTaskTabsList, setPrimaryTaskTabsList] = useState<HTMLDivElement | null>(null);
  const primaryTaskTabTriggerRefs = useRef<Record<PrimaryTaskMode, HTMLButtonElement | null>>({
    workspace: null,
    grouped: null,
    main: null,
  });
  const [primaryTaskIndicatorStyle, setPrimaryTaskIndicatorStyle] = useState<CSSProperties>({
    opacity: 0,
    transform: "translateX(0px)",
    width: 0,
  });
  const lastStableTaskGroupTogglePresentationRef =
    useRef<SidebarTaskGroupTogglePresentation | null>(null);
  const handleCollapsedGroupedTaskGroupIdsChange = useCallback(
    (updater: SetStateAction<Set<string>>) => {
      setCollapsedGroupedTaskGroupIds((currentGroupIds) => {
        const nextGroupIds = typeof updater === "function" ? updater(currentGroupIds) : updater;
        if (nextGroupIds === currentGroupIds) {
          return currentGroupIds;
        }
        // grouped 展开态是本端用户偏好，不能只保存在 React 内存里。
        // 单组点击、批量按钮、拖拽临时收起后的恢复都必须同步到 localStorage。
        persistGroupedTaskCollapsedGroupIds(nextGroupIds);
        return nextGroupIds;
      });
    },
    [],
  );
  const handleGroupedTaskGroupIdsChange = useCallback(
    (nextGroupIds: string[]) => {
      if (
        nextGroupIds.length === 0 &&
        !groupedTaskGroupIdsHydrated &&
        groupedTaskGroupSnapshotHasGroups !== false &&
        (lastNonEmptyGroupedTaskGroupIds.length > 0 || collapsedGroupedTaskGroupIds.size > 0)
      ) {
        // 从 Project 切回 Group 或重启后首进 Group 时，
        // 子列表首帧还没加载 sqlite view，会先回传空 groupIds。
        // 这个瞬时空快照不能当成“所有 group 已删除”，否则会把用户收起偏好
        // prune 成空并写回 localStorage。
        return;
      }

      setGroupedTaskGroupIdsHydrated(true);
      setGroupedTaskGroupSnapshotHasGroups(nextGroupIds.length > 0);
      if (nextGroupIds.length > 0) {
        setLastNonEmptyGroupedTaskGroupIds(nextGroupIds);
      }
      setGroupedTaskGroupIds((currentGroupIds) =>
        currentGroupIds.length === nextGroupIds.length &&
        currentGroupIds.every((groupId, index) => groupId === nextGroupIds[index])
          ? currentGroupIds
          : nextGroupIds,
      );
      setCollapsedGroupedTaskGroupIds((currentGroupIds) => {
        const nextCollapsedGroupIds = pruneCollapsedGroupedTaskGroupIds(
          currentGroupIds,
          nextGroupIds,
        );
        if (
          nextCollapsedGroupIds.size === currentGroupIds.size &&
          [...nextCollapsedGroupIds].every((groupId) => currentGroupIds.has(groupId))
        ) {
          return currentGroupIds;
        }
        // 刷新或重启后需要从 localStorage 恢复 grouped 展开态；
        // view 刷新时也要清掉已删除 group 的旧收起记录，避免新 group 被旧状态误命中。
        persistGroupedTaskCollapsedGroupIds(nextCollapsedGroupIds);
        return nextCollapsedGroupIds;
      });
    },
    [
      groupedTaskGroupIdsHydrated,
      groupedTaskGroupSnapshotHasGroups,
      collapsedGroupedTaskGroupIds.size,
      lastNonEmptyGroupedTaskGroupIds.length,
    ],
  );

  useEffect(() => {
    if (!fileTreeOpenRequest) {
      return;
    }
    setFileTreeTarget(fileTreeOpenRequest.target);
    setIsFileTreeOpen(true);
  }, [fileTreeOpenRequest]);
  useEffect(() => {
    onFileTreeOpenChange?.(isFileTreeOpen);
  }, [isFileTreeOpen, onFileTreeOpenChange]);
  useEffect(() => {
    return () => onFileTreeOpenChange?.(false);
  }, [onFileTreeOpenChange]);
  useEffect(() => {
    persistSidebarTaskPreferences({
      organizeBy: taskOrganizeBy,
      sortBy: taskSortBy,
    });
  }, [taskOrganizeBy, taskSortBy]);
  useEffect(() => {
    if (taskOrganizeBy === "project" || taskOrganizeBy === "chronological") {
      setWorkspaceTaskOrganizeBy(taskOrganizeBy);
    }
  }, [taskOrganizeBy]);
  const taskViewMode = resolveSidebarTaskViewMode({
    showArchivedTasks,
    taskOrganizeBy,
  });
  const effectiveTaskViewMode = taskViewMode;
  const visibleWorkspaceTaskKeys = useMemo(
    () =>
      resolveVisibleWorkspaceTaskKeys({
        enabled:
          effectiveTaskViewMode === "workspace" && projectsSectionOpen,
        expandedWorkspacePaths,
        workspaces: projectWorkspaceTabs,
      }),
    [
      effectiveTaskViewMode,
      expandedWorkspacePaths,
      projectWorkspaceTabs,
      projectsSectionOpen,
    ],
  );
  useEffect(() => {
    // 交互规则：分页进度只属于当前可见且已展开的 workspace。
    // 单组/项目区/全部收起、切换视图或移除 workspace 都通过同一可见集合清理，
    // 避免不同收起入口各自维护重置逻辑而出现遗漏。
    setWorkspaceTaskVisibleLimitByKey((current) =>
      retainWorkspaceTaskVisibleLimits(current, visibleWorkspaceTaskKeys),
    );
  }, [visibleWorkspaceTaskKeys]);
  useEffect(() => {
    if (taskViewMode !== "grouped") {
      setGroupedStickyHeader(null);
    }
  }, [taskViewMode]);
  const [createGroupedTaskGroupAction, setCreateGroupedTaskGroupAction] = useState<
    (() => void) | null
  >(null);
  const [createGroupedTaskDraftAction, setCreateGroupedTaskDraftAction] = useState<
    (() => void) | null
  >(null);
  const handleCreateGroupActionChange = useCallback((action: (() => void) | null) => {
    setCreateGroupedTaskGroupAction(() => action);
  }, []);
  const handleCreateDraftTaskActionChange = useCallback((action: (() => void) | null) => {
    setCreateGroupedTaskDraftAction(() => action);
  }, []);
  const shouldShowPinnedTasks =
    // grouped 主体会主动过滤 pinned task；如果同页不渲染全局置顶区，
    // 从 Header 置顶当前任务后整条 row 会无处展示，看起来像 session 被删除。
    taskViewMode === "workspace" ||
    taskViewMode === "timeline" ||
    taskViewMode === "archived" ||
    taskViewMode === "grouped";
  const workspaceScrollRef = useRef<HTMLDivElement | null>(null);
  const [showWorkspaceTopMask, setShowWorkspaceTopMask] = useState(false);
  const [showWorkspaceBottomMask, setShowWorkspaceBottomMask] = useState(false);
  const workspaceSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
  );
  const purposeSectionSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const localeMenuValue = localePreference === "system" ? "system" : localePreference;
  const workspaceTaskLists = useWorkspaceTaskLists({
    workspaceTabs: projectWorkspaceTabs,
    activeWorkspacePath: workspacePath,
    activeWorkspaceIdentity: workspaceIdentity,
    sortBy: taskSortBy,
    visibleLimitByWorkspaceKey: workspaceTaskVisibleLimitByKey,
    defaultVisibleLimit: WORKSPACE_TASK_PAGE_SIZE,
  });
  const workspaceTaskGroupByKey = useMemo(
    () =>
      new Map(
        workspaceTaskLists.groups.map((group) => [
          buildTaskWorkspaceKey(group.workspacePath, group.workspaceIdentity),
          group,
        ]),
      ),
    [workspaceTaskLists.groups],
  );
  // ZAICODE：运行中会话（全局计数 + 就绪度）、优先级分组（MAIN0..SIDE2）与“运行中置顶”排序。
  const zaicodeMode = isZaicodeProductMode();
  const zaicodePrefs = useZaicodeSidebarPrefs();
  const zaicodeProjectToolsView = zaicodePrefs.projectToolsView;
  useZaicodeProjectResourceConsumer(
    isZaicodeProductMode() && _isSidebarVisible && zaicodePrefs.resourceIndicators !== "off",
    ZAICODE_RESOURCE_REFRESH_MS[zaicodePrefs.resourcePreset].sidebar,
  );
  const zaicodeLiveRuns = useZaicodeLiveRuns((state) => state.runs);
  const zaicodeHasLiveRunHints = Object.keys(zaicodeLiveRuns).length > 0;
  useEffect(() => {
    if (!zaicodeMode) return undefined;
    // T-295B: reconcile the union rows, so an authoritative live terminal
    // clears a stale hint even while the committed cache still shows the old
    // running row. Grace, mounted views and invalidation stay inside reconcile.
    const tasks = selectReconcileRows(
      workspaceTaskLists.groups,
      workspaceTaskLists.sessionsIndexItems,
    );
    reconcileZaicodeLiveRuns(tasks);
    if (!zaicodeHasLiveRunHints) return undefined;
    // SRC-162: the hint's grace window has to expire on the clock, not only when the index of
    // that project happens to push again. A project nobody had open kept "working" for as long
    // as its index stayed quiet, and only opening it revealed the run had ended long ago.
    const timer = window.setInterval(
      () =>
        reconcileZaicodeLiveRuns(
          selectReconcileRows(
            workspaceTaskLists.groups,
            workspaceTaskLists.sessionsIndexItems,
          ),
        ),
      ZAICODE_LIVE_RUN_RECONCILE_MS,
    );
    return () => window.clearInterval(timer);
  }, [
    workspaceTaskLists.groups,
    workspaceTaskLists.sessionsIndexItems,
    zaicodeMode,
    zaicodeHasLiveRunHints,
  ]);
  const zaicodeStoredTodos = useZaicodeTodoProgress((state) => state.bySession);
  const publishZaicodeRunningSessions = useZaicodeRunningSessions((state) => state.publish);
  // SRC-081: a minute tick, so a session that went quiet leaves the "working" list by itself.
  const zaicodeStallNow = useZaicodeGatedNow(() => 60_000);
  useZaicodeArchiveUndoShortcut(zaicodeMode);
  // Operator 2026-12-18: LIVE rows must only move up, not reshuffle on every
  // activity tick. Each project keeps the start of its current LIVE episode.
  const zaicodeLiveEpisodesRef = useRef<Map<string, number>>(new Map());
  const zaicodeLiveIncludeWaiting = zaicodePrefs.liveIncludeWaiting;
  const zaicodeLiveHoldMs = zaicodePrefs.liveHoldMs;
  const zaicodeLiveRemainInPosition = zaicodePrefs.liveRemainInPosition;
  const zaicodeProjectLive = useMemo(() => {
    const byKey = new Map<string, ZaicodeProjectLive>();
    const all: ZaicodeRunningSession[] = [];
    if (!zaicodeMode) return { byKey, all };
    // T-294: index live items by workspace so each project's running inputs
    // union its committed group rows with the authoritative live observation.
    // Committed rows can lag for background projects (discarded refresh
    // flights, cached membership, visible slicing); without this the project
    // reads as idle once its mounted-view hint expires.
    const liveItemsByWorkspaceKey = new Map<string, ZCodeTaskMeta[]>();
    for (const item of workspaceTaskLists.sessionsIndexItems) {
      const itemKey = buildTaskWorkspaceKey(item.workspacePath, item.workspaceIdentity);
      const list = liveItemsByWorkspaceKey.get(itemKey);
      if (list) list.push(item);
      else liveItemsByWorkspaceKey.set(itemKey, [item]);
    }
    for (const group of workspaceTaskLists.groups) {
      const key = buildTaskWorkspaceKey(group.workspacePath, group.workspaceIdentity);
      const runningInputs = unionCommittedAndLiveSessionRows(
        group.items,
        liveItemsByWorkspaceKey.get(key) ?? EMPTY_WORKSPACE_TASK_ITEMS,
        key,
        zaicodeStallNow,
        false,
        workspaceTaskLists.membershipByWorkspaceKey.get(key)?.deletedIds,
      );
      const running = runningSessionsOf(
        key,
        runningInputs,
        zaicodeStoredTodos,
        {
          workspacePath: group.workspacePath,
          ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        },
        zaicodeStallNow,
      );
      all.push(...running);
      for (const sessionId of zaicodeLiveRunIdsIn(zaicodeLiveRuns, group.workspacePath)) {
        if (workspaceTaskLists.membershipByWorkspaceKey.get(key)?.deletedIds.has(sessionId)) continue;
        if (running.some((session) => session.sessionId === sessionId)) continue;
        const task = group.items.find((item) => item.taskId === sessionId);
        const session = {
          sessionId,
          title: task?.title || sessionId,
          ratio: 0,
          workspaceKey: key,
          workspacePath: group.workspacePath,
          ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        };
        running.push(session);
        all.push(session);
      }
      byKey.set(key, {
        ...projectLiveOf(
          runningInputs,
          running.map((session) => session.ratio),
        ),
        running: running.length,
      });
    }
    const now = Date.now();
    const membership = {
      liveIncludeWaiting: zaicodeLiveIncludeWaiting,
      liveHoldMs: zaicodeLiveHoldMs,
      liveRemainInPosition: zaicodeLiveRemainInPosition,
    };
    const episodes = advanceZaicodeLiveEpisodes(
      zaicodeLiveEpisodesRef.current,
      [...byKey.keys()],
      (key) => isZaicodeProjectLiveNow(byKey.get(key), membership, now),
      (key) => {
        const live = byKey.get(key);
        return live && live.since > 0 ? live.since : (live?.lastActivityAt ?? 0);
      },
      now,
    );
    zaicodeLiveEpisodesRef.current = episodes;
    for (const [key, live] of byKey) {
      const liveSince = episodes.get(key);
      if (liveSince !== undefined) byKey.set(key, { ...live, liveSince });
    }
    return { byKey, all };
  }, [
    workspaceTaskLists.groups,
    workspaceTaskLists.sessionsIndexItems,
    zaicodeMode,
    zaicodeStoredTodos,
    zaicodeStallNow,
    zaicodeLiveRuns,
    zaicodeLiveIncludeWaiting,
    zaicodeLiveHoldMs,
    zaicodeLiveRemainInPosition,
  ]);
  useEffect(() => {
    if (zaicodeMode) publishZaicodeRunningSessions(zaicodeProjectLive.all);
  }, [publishZaicodeRunningSessions, zaicodeMode, zaicodeProjectLive.all]);
  const liveZaicodeProjectSections = useMemo(() => {
    const keyOf = (tab: (typeof projectWorkspaceTabs)[number]) =>
      buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
    if (!zaicodeMode) {
      return [{ group: null as ZaicodeProjectSectionGroup | null, tabs: [...projectWorkspaceTabs], folded: false }];
    }
    const tabByKey = new Map(projectWorkspaceTabs.map((tab) => [keyOf(tab), tab] as const));
    return orderZaicodeProjectSections(
      projectWorkspaceTabs.map(keyOf),
      { prefs: zaicodePrefs, liveOf: (key) => zaicodeProjectLive.byKey.get(key) },
    ).map((section) => ({
      group: section.group,
      tabs: section.keys.flatMap((key) => {
        const tab = tabByKey.get(key);
        return tab ? [tab] : [];
      }),
      folded:
        section.group !== null &&
        section.group !== "LIVE" &&
        zaicodePrefs.collapsedSlots.includes(section.group),
    }));
  }, [projectWorkspaceTabs, zaicodeMode, zaicodePrefs, zaicodeProjectLive.byKey]);
  // While a project is being dragged the section layout is frozen: a session
  // starting/finishing (LIVE-first order) or a slot change mid-drag used to
  // reorder the sortable items under dnd-kit and leave rows translated off
  // the bottom of the list.
  const [frozenZaicodeProjectSections, setFrozenZaicodeProjectSections] = useState<
    typeof liveZaicodeProjectSections | null
  >(null);
  const liveZaicodeProjectSectionsRef = useRef(liveZaicodeProjectSections);
  liveZaicodeProjectSectionsRef.current = liveZaicodeProjectSections;
  const zaicodeFolders = useZaicodeProjectFolders();
  const zaicodeProjectSections = frozenZaicodeProjectSections ?? liveZaicodeProjectSections;
  // Wave 4: the folder/pin plan over the same project list. The slot sections
  // above are untouched -- this only decides which folder a project sits under
  // and whether it is pinned, so organizing a project can never change what
  // the sidebar already worked out about live work.
  const zaicodeFolderPlan = useMemo(
    () =>
      zaicodeMode
        ? buildProjectOrganizationView(
            zaicodeFolders,
            zaicodeProjectSections,
            (tab: { workspacePath: string; workspaceIdentity?: string }) =>
              resolveProjectId(
                zaicodeFolders,
                buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
              ),
          )
        : null,
    [zaicodeFolders, zaicodeMode, zaicodeProjectSections],
  );
  // SRC-083: the count the removed "No folder" row used to carry.
  const zaicodeUnfiledCount = zaicodeFolderPlan?.folders.find((view) => view.unfiled)?.count ?? 0;
  /**
   * Resolve each project's pin and folder visibility independently of slots.
   * Folder controls live above the slots, so even empty folders remain reachable.
   */
  const zaicodeRowPlan = useMemo(() => {
    const rows = new Map<
      string,
      { folderId: string; pinned: boolean; hidden: boolean }
    >();
    if (!zaicodeFolderPlan) return rows;
    for (const section of zaicodeProjectSections) {
      for (const tab of section.folded ? [] : section.tabs) {
        const projectId = resolveProjectId(
          zaicodeFolders,
          buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
        );
        const view = zaicodeFolderPlan.folders.find((candidate) => candidate.projects.includes(projectId));
        const folderId = view?.unfiled ? "unfiled" : (view?.folder?.id ?? "unfiled");
        rows.set(tab.id, {
          folderId,
          pinned: zaicodeFolderPlan.rowByProject.get(projectId)?.pinned === true,
          // A collapsed folder keeps its header and its count; only its rows go.
          hidden: view ? isFolderHidingRows(view) : false,
        });
      }
    }
    return rows;
  }, [zaicodeFolderPlan, zaicodeFolders, zaicodeProjectSections]);
  /**
   * Wave 4 B: a pinned project is drawn before the rest of ITS OWN slot
   * section, and the caller's order is left alone otherwise.
   */
  const zaicodeRenderSections = useMemo(
    () =>
      zaicodeProjectSections.map((section) => ({
        ...section,
        projectCount: section.tabs.length,
        tabs: section.folded
          ? []
          : orderSectionTabs(section.tabs, (tab) => zaicodeRowPlan.get(tab.id)?.pinned === true),
      })),
    [zaicodeProjectSections, zaicodeRowPlan],
  );
  const zaicodeOrderedProjectTabs = useMemo(
    () => zaicodeRenderSections.flatMap((section) => section.tabs),
    [zaicodeRenderSections],
  );
  const handleShowMoreWorkspaceTasks = useCallback((workspaceKey: string) => {
    setWorkspaceTaskVisibleLimitByKey((current) =>
      increaseWorkspaceTaskVisibleLimit(current, workspaceKey),
    );
  }, []);
  const handleOpenWorkspaceFileTree = useCallback((target: SidebarFileTreeTarget) => {
    setFileTreeTarget(target);
    setIsFileTreeOpen(true);
  }, []);
  const workspaceScrollMaskStyle = useMemo<CSSProperties>(() => {
    const baseStyle: CSSProperties = { overflowAnchor: "none" };
    // SRC-043: no CSS mask on the scroller. A mask over the whole scrolling list
    // is recomposited on every scroll frame; the pixel UI has hard edges anyway.
    if (isZaicodeProductMode()) {
      // T-546: live status refreshes rewrite row content (elapsed counter, badges,
      // session rows) without touching `expandedWorkspacePaths`. Opting out of
      // scroll anchoring let every one of those height changes drag the viewport,
      // which reads as the tree revealing its folders again once per poll. Anchor
      // normally, and keep the opt-out only while a drag is moving DOM nodes --
      // there anchoring would fight dnd-kit's own transforms.
      return { overflowAnchor: activeWorkspaceDragId ? "none" : "auto" };
    }
    if (!showWorkspaceTopMask && !showWorkspaceBottomMask) {
      return baseStyle;
    }
    const topStop = showWorkspaceTopMask ? "transparent 0px, black 32px" : "black 0px, black 32px";
    const bottomStop = showWorkspaceBottomMask
      ? "black calc(100% - 32px), transparent 100%"
      : "black calc(100% - 32px), black 100%";

    return {
      ...baseStyle,
      // 这里直接对滚动容器应用 CSS mask，而不是盖一层 overlay。
      // 这样顶部和底部的渐隐都会作用在真实内容上，并且滚到边界时能立刻消失。
      WebkitMaskImage: `linear-gradient(to bottom, ${topStop}, ${bottomStop})`,
      maskImage: `linear-gradient(to bottom, ${topStop}, ${bottomStop})`,
      WebkitMaskRepeat: "no-repeat",
      maskRepeat: "no-repeat",
      WebkitMaskSize: "100% 100%",
      maskSize: "100% 100%",
    };
  }, [activeWorkspaceDragId, showWorkspaceBottomMask, showWorkspaceTopMask]);

  const resetWorkspaceDrag = useCallback(() => {
    setActiveWorkspaceDragId(null);
    setActiveWorkspaceDragWidth(null);
    setFrozenZaicodeProjectSections(null);
  }, []);
  const handleWorkspaceDragStart = useCallback((event: DragStartEvent) => {
    setZaicodeDragShift(Boolean((event.activatorEvent as PointerEvent | null)?.shiftKey));
    setFrozenZaicodeProjectSections(liveZaicodeProjectSectionsRef.current);
    setActiveWorkspaceDragId(String(event.active.id));
    setActiveWorkspaceDragWidth(event.active.rect.current.initial?.width ?? null);
  }, []);
  const handleWorkspaceDragCancel = useCallback(
    (_event: DragCancelEvent) => {
      resetWorkspaceDrag();
    },
    [resetWorkspaceDrag],
  );
  const handleWorkspaceDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      resetWorkspaceDrag();
      if (!over || active.id === over.id) {
        return;
      }
      if (zaicodeMode) playZaicodeSound("sidebar.drop");
      // ZAICODE slot drop (Shift + hold): the target is a slot, not a position.
      const droppedSlot = zaicodeMode ? readZaicodeSlotDropTarget(over.id) : null;
      if (droppedSlot) {
        const droppedTab = projectWorkspaceTabs.find((tab) => tab.id === String(active.id));
        if (droppedTab) {
          zaicodePrefs.setGroup(buildTaskWorkspaceKey(droppedTab.workspacePath, droppedTab.workspaceIdentity), droppedSlot);
        }
        return;
      }

      // ZAICODE 分组：拖到另一组的项目上，即把该项目移入那一组。
      if (zaicodeMode && zaicodePrefs.slots) {
        const activeTab = projectWorkspaceTabs.find((tab) => tab.id === String(active.id));
        const overTab = projectWorkspaceTabs.find((tab) => tab.id === String(over.id));
        if (activeTab && overTab) {
          const activeKey = buildTaskWorkspaceKey(activeTab.workspacePath, activeTab.workspaceIdentity);
          const overGroup = slotGroupOf(
            zaicodePrefs.groups,
            buildTaskWorkspaceKey(overTab.workspacePath, overTab.workspaceIdentity),
            zaicodePrefs.defaultSlot,
          );
          if (slotGroupOf(zaicodePrefs.groups, activeKey, zaicodePrefs.defaultSlot) !== overGroup) {
            zaicodePrefs.setGroup(activeKey, overGroup);
          }
        }
      }
      // 项目拖拽只展示 project 子序列，但 tabStore 保存的是全量 workspace 顺序。
      // 直接混用两个索引会在 conversation workspace 存在时把项目落到错误位置。
      const indices = resolveWorkspaceDragGlobalIndices({
        activeId: String(active.id),
        overId: String(over.id),
        projectTabs: projectWorkspaceTabs,
        workspaceTabs,
      });
      if (indices) {
        reorderWorkspaceTabs(indices.fromIndex, indices.toIndex);
      }
    },
    [projectWorkspaceTabs, reorderWorkspaceTabs, resetWorkspaceDrag, workspaceTabs, zaicodeMode, zaicodePrefs],
  );
  const zaicodeSlotDrop = useZaicodeSlotDropArming(
    Boolean(activeWorkspaceDragId) && zaicodeMode && zaicodePrefs.slots,
    zaicodeDragShift,
  );
  const zaicodeSlotDropArmedRef = zaicodeSlotDrop.armedRef;
  const zaicodeSlotCollision = useMemo(
    () => createZaicodeSlotDropCollision(() => zaicodeSlotDropArmedRef.current),
    [zaicodeSlotDropArmedRef],
  );
  const activeWorkspaceDragTab = useMemo(
    () =>
      activeWorkspaceDragId
        ? (projectWorkspaceTabs.find((tab) => tab.id === activeWorkspaceDragId) ?? null)
        : null,
    [activeWorkspaceDragId, projectWorkspaceTabs],
  );

  const handleThemeChange = useCallback(
    (value: string) => {
      if (
        value === "light" ||
        value === "dark" ||
        value === "zai-light" ||
        value === "zai-dark" ||
        value === "system"
      ) {
        setTheme(value);
      }
    },
    [setTheme],
  );

  const handleLocaleChange = useCallback(
    (value: string) => {
      if (value === "system") {
        setLocalePreference("system");
        return;
      }
      if (isLocale(value)) {
        setLocalePreference(value as Locale);
      }
    },
    [setLocalePreference],
  );

  const handleOpenPluginStoreMain = useCallback(() => {
    onOpenPluginStore?.();
  }, [onOpenPluginStore]);
  const handleOpenAutomationsMain = useCallback(() => {
    onOpenAutomations?.();
  }, [onOpenAutomations]);
  const handleOpenCodingPlanUpgrade = useCallback(
    (
      providerId: string,
      funnelContext?: import("@/lib/codingPlanFunnelTelemetry.js").CodingPlanFunnelContext,
    ) => {
      openCodingPlanUpgrade({
        providerId,
        funnelContext,
      });
    },
    [openCodingPlanUpgrade],
  );
  const activeTaskId = useZCodeSessionStore(
    (state) =>
      // Web 远程控制从全局 task 入口进入远端 workspace 时，会先按
      // workspaceIdentity 写入 activeTaskId；如果侧栏仍然只读 path-only 桶，
      // 当前任务高亮会丢失，也会把后续选择误判成未激活。
      selectWorkspaceZCodeState(state, workspacePath, workspaceIdentity).activeTaskId,
  );
  // ZAICODE：发布会话导航（头部计量条点击、循环切换会话、F 键切换项目）。
  const publishZaicodeSessionNav = useZaicodeSessionNav((state) => state.publish);
  const publishZaicodeSessionBriefs = useZaicodeSessionBriefs((state) => state.publish);
  useEffect(() => {
    if (!zaicodeMode) return;
    const waiting: ZaicodeSessionRef[] = [];
    const briefs: ZaicodeSessionBrief[] = [];
    let recent: ZaicodeSessionRef[] = [];
    for (const group of workspaceTaskLists.groups) {
      const location = {
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
      };
      const key = buildTaskWorkspaceKey(group.workspacePath, group.workspaceIdentity);
      // 与运行状态读取同一 live index；分页缓存旧完成态不能阻断后台错误重试和目标续跑。
      // HUNT-007: 排除负向成员（tombstone 删除、归档、置顶），防止已被移除的会话被 live-only 重新复活进入自动重试。
      const membership = workspaceTaskLists.membershipByWorkspaceKey.get(key);
      const currentItems = membership?.ready ? unionCommittedAndLiveSessionRows(
        group.items,
        workspaceTaskLists.sessionsIndexItems,
        key,
        Date.now(),
        true,
        membership.excludedIds,
      ) : [];
      waiting.push(...waitingSessionsOf(key, currentItems, location));
      for (const task of currentItems) briefs.push(zaicodeSessionBriefOf(task, key, location));
      if (group.workspacePath === workspacePath) {
        recent = [...group.items]
          .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
          .slice(0, 30)
          .map((task) => ({ sessionId: task.taskId, title: task.title || task.taskId, ...location }));
      }
    }
    // SRC-043: CONTINUE ALL and DONE read these facts; unchanged ones keep their identity.
    publishZaicodeSessionBriefs(briefs);
    publishZaicodeSessionNav({
      open: (path, taskId, identity) => handleTaskRowSelect(path, taskId, identity),
      activeTaskId: activeTaskId ?? null,
      activeWorkspacePath: workspacePath,
      waiting,
      recent,
      projects: zaicodeOrderedProjectTabs.map((tab) => () => activateTab(tab.id)),
      projectList: zaicodeProjectSections.flatMap((section) =>
        section.tabs.map((tab) => ({
          path: tab.workspacePath,
          ...(tab.workspaceIdentity ? { identity: tab.workspaceIdentity } : {}),
          name: tab.label || tab.workspacePath,
        })),
      ),
    });
  }, [
    activateTab,
    activeTaskId,
    handleTaskRowSelect,
    publishZaicodeSessionBriefs,
    publishZaicodeSessionNav,
    workspacePath,
    workspaceTaskLists.groups,
    workspaceTaskLists.sessionsIndexItems,
    workspaceTaskLists.excludedIds,
    zaicodeMode,
    zaicodeOrderedProjectTabs,
    zaicodeProjectSections,
  ]);

  useEffect(() => {
    const scrollNode = workspaceScrollRef.current;
    if (!scrollNode) {
      return;
    }

    const contentNode = scrollNode.firstElementChild;

    const updateWorkspaceScrollMask = () => {
      const hasOverflow = scrollNode.scrollHeight > scrollNode.clientHeight + 1;
      const isAtTop = scrollNode.scrollTop <= 1;
      const isAtBottom =
        scrollNode.scrollTop + scrollNode.clientHeight >= scrollNode.scrollHeight - 1;

      setShowWorkspaceTopMask(hasOverflow && !isAtTop);
      setShowWorkspaceBottomMask(hasOverflow && !isAtBottom);
    };

    // RAF-based debounce to coalesce resize events
    let rafId: number | null = null;
    let latestCallback = updateWorkspaceScrollMask;
    const debouncedUpdate = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        latestCallback();
      });
    };

    // workspace 列表的滚动条只在内容溢出后才出现。
    // 如果只监听 scroll，像"展开 workspace 后首次产生滚动条"这类场景不会立刻出现顶部/底部渐隐；
    // 这里同时监听容器与内容尺寸变化，让 mask 能跟随内容增减和滚动位置一起更新。
    updateWorkspaceScrollMask();

    const resizeObserver = new ResizeObserver(() => {
      latestCallback = updateWorkspaceScrollMask;
      debouncedUpdate();
    });
    resizeObserver.observe(scrollNode);
    if (contentNode instanceof HTMLElement) {
      resizeObserver.observe(contentNode);
    }

    scrollNode.addEventListener("scroll", updateWorkspaceScrollMask, {
      passive: true,
    });
    window.addEventListener("resize", debouncedUpdate);

    return () => {
      resizeObserver.disconnect();
      scrollNode.removeEventListener("scroll", updateWorkspaceScrollMask);
      window.removeEventListener("resize", debouncedUpdate);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [expandedWorkspacePaths, workspaceTabs.length]);

  const isGroupedTaskGroupView = !showArchivedTasks && taskOrganizeBy === "grouped";
  const toggleableGroupedTaskGroupIds =
    groupedTaskGroupIds.length > 0
      ? groupedTaskGroupIds
      : groupedTaskGroupSnapshotHasGroups === false
        ? []
        : lastNonEmptyGroupedTaskGroupIds;
  const showOptimisticGroupedTaskGroupToggle =
    isGroupedTaskGroupView &&
    !groupedTaskGroupIdsHydrated &&
    groupedTaskGroupSnapshotHasGroups !== false;
  const showToggleAllGroupedTaskGroups =
    isGroupedTaskGroupView &&
    (groupedTaskGroupIds.length > 0 || showOptimisticGroupedTaskGroupToggle);
  const canToggleAllGroupedTaskGroups =
    isGroupedTaskGroupView && toggleableGroupedTaskGroupIds.length > 0;
  const areAllToggleableGroupedTaskGroupsOpen = areAllGroupedTaskGroupsExpanded(
    toggleableGroupedTaskGroupIds,
    collapsedGroupedTaskGroupIds,
  );
  const canToggleAllProjectTaskGroups =
    !showArchivedTasks && taskOrganizeBy === "project" && projectWorkspaceTabs.length > 0;
  const showToggleAllTaskGroups = canToggleAllProjectTaskGroups || showToggleAllGroupedTaskGroups;
  const canToggleAllTaskGroups = canToggleAllProjectTaskGroups || canToggleAllGroupedTaskGroups;
  const areAllTaskGroupsExpanded =
    taskOrganizeBy === "grouped"
      ? areAllToggleableGroupedTaskGroupsOpen
      : projectsSectionOpen && areAllWorkspaceGroupsExpanded;
  const toggleAllTaskGroupsTransitionPending = showOptimisticGroupedTaskGroupToggle;
  const toggleAllTaskGroupsPresentation = resolveSidebarTaskGroupTogglePresentation({
    current: {
      visible: showToggleAllTaskGroups,
      canToggle: canToggleAllTaskGroups,
      areAllExpanded: areAllTaskGroupsExpanded,
      transitionPending: toggleAllTaskGroupsTransitionPending,
    },
    previous: lastStableTaskGroupTogglePresentationRef.current,
  });
  // ZAICODE (SRC-044): the third view, "project = MAIN", is the project view with its own switch.
  const zaicodeProjectIsMain = useZaicodeSidebarPrefs((state) => state.projectIsMain);
  const activePrimaryTaskMode: PrimaryTaskMode =
    taskOrganizeBy === "grouped" ? "grouped" : zaicodeMode && zaicodeProjectIsMain ? "main" : "workspace";
  const workspaceTaskViewValue = taskOrganizeBy === "chronological" ? "chronological" : "project";
  const showTaskViewFilter = activePrimaryTaskMode !== "grouped" || showArchivedTasks;
  const showWorkspaceViewOptions = activePrimaryTaskMode !== "grouped" && !showArchivedTasks;
  const showTaskSortOptions = activePrimaryTaskMode !== "grouped" || showArchivedTasks;
  const handlePrimaryTaskModeChange = useCallback(
    (value: string) => {
      if (zaicodeMode) playZaicodeSound("sidebar.mode");
      logger.debug("[WorkspaceSidebar] 切换任务一级视图", {
        from: taskOrganizeBy,
        to: value,
        groupedHydrated: groupedTaskGroupIdsHydrated,
        groupedCount: groupedTaskGroupIds.length,
        lastGroupedCount: lastNonEmptyGroupedTaskGroupIds.length,
      });
      if (value === "grouped") {
        setGroupedTaskGroupIdsHydrated(false);
        setTaskOrganizeBy("grouped");
        return;
      }
      if (value === "workspace" || value === "main") {
        if (zaicodeMode) useZaicodeSidebarPrefs.getState().update({ projectIsMain: value === "main" });
        setTaskOrganizeBy(workspaceTaskOrganizeBy);
      }
    },
    [
      groupedTaskGroupIds.length,
      groupedTaskGroupIdsHydrated,
      lastNonEmptyGroupedTaskGroupIds.length,
      taskOrganizeBy,
      workspaceTaskOrganizeBy,
      zaicodeMode,
    ],
  );
  const handleWorkspaceTaskViewChange = useCallback((value: string) => {
    if (value !== "project" && value !== "chronological") {
      return;
    }
    setWorkspaceTaskOrganizeBy(value);
    setTaskOrganizeBy(value);
  }, []);
  const handleToggleAllTaskGroups = useCallback(() => {
    if (!canToggleAllTaskGroups) {
      return;
    }
    if (taskOrganizeBy === "grouped") {
      if (toggleableGroupedTaskGroupIds.length === 0) {
        return;
      }
      handleCollapsedGroupedTaskGroupIdsChange(
        areAllToggleableGroupedTaskGroupsOpen ? new Set(toggleableGroupedTaskGroupIds) : new Set(),
      );
      return;
    }
    if (projectsSectionOpen && areAllWorkspaceGroupsExpanded) {
      handleProjectSectionOpenChange(false);
      collapseAllWorkspaceTabs(workspacePaths);
      return;
    }

    handleProjectSectionOpenChange(true);
    expandAllWorkspaceTabs(workspacePaths);
  }, [
    areAllWorkspaceGroupsExpanded,
    areAllToggleableGroupedTaskGroupsOpen,
    canToggleAllTaskGroups,
    collapseAllWorkspaceTabs,
    expandAllWorkspaceTabs,
    handleCollapsedGroupedTaskGroupIdsChange,
    handleProjectSectionOpenChange,
    projectsSectionOpen,
    taskOrganizeBy,
    toggleableGroupedTaskGroupIds,
    workspacePaths,
  ]);
  useEffect(() => {
    // Group 视图会在切换后的下一轮子组件渲染里回传 group ids。
    // 如果切换帧直接使用未 hydrate 的模型，按钮会短暂变成 disabled/expand 图标，造成闪动。
    // 因此在待 hydrate 期间复用上一帧展示模型；真实点击能力仍由 handleToggleAllTaskGroups 的当前状态 guard。
    if (!toggleAllTaskGroupsTransitionPending) {
      lastStableTaskGroupTogglePresentationRef.current = toggleAllTaskGroupsPresentation;
    }
  }, [toggleAllTaskGroupsPresentation, toggleAllTaskGroupsTransitionPending]);

  useLayoutEffect(() => {
    const listNode = primaryTaskTabsList;
    if (!listNode) {
      return;
    }

    const updateIndicator = () => {
      const activeTrigger = primaryTaskTabTriggerRefs.current[activePrimaryTaskMode];
      if (!activeTrigger) {
        return;
      }

      const nextTransform = `translateX(${activeTrigger.offsetLeft}px)`;
      const nextWidth = activeTrigger.offsetWidth;
      setPrimaryTaskIndicatorStyle((current) =>
        current.opacity === 1 && current.transform === nextTransform && current.width === nextWidth
          ? current
          : {
              opacity: 1,
              transform: nextTransform,
              width: nextWidth,
            },
      );
    };

    let animationFrameId: number | null = null;
    const scheduleUpdate = () => {
      if (animationFrameId !== null) {
        return;
      }
      animationFrameId = requestAnimationFrame(() => {
        animationFrameId = null;
        updateIndicator();
      });
    };

    updateIndicator();

    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleUpdate);
    resizeObserver?.observe(listNode);
    for (const triggerNode of Object.values(primaryTaskTabTriggerRefs.current)) {
      if (triggerNode) {
        resizeObserver?.observe(triggerNode);
      }
    }
    window.addEventListener("resize", scheduleUpdate);

    return () => {
      if (animationFrameId !== null) {
        cancelAnimationFrame(animationFrameId);
      }
      resizeObserver?.disconnect();
      window.removeEventListener("resize", scheduleUpdate);
    };
  }, [activePrimaryTaskMode, primaryTaskTabsList]);

  const archivedTasksActionLabel = intl.formatMessage({
    // 归档视图打开后按钮图标会切换为 X，之前 tooltip 仍固定显示“归档”，
    // 图标语义与文案不一致。打开态统一改成 Close，同时同步 aria-label。
    id: showArchivedTasks ? "common.close" : "workspaceSidebar.toggleArchivedTasks",
  });
  const projectAddMenu = useMemo(
    () => (
      <DropdownMenu>
        <ControlHintTooltip
          title={intl.formatMessage({
            id: "workspaceSidebar.addProject",
          })}
        >
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-foreground-subtle hover:text-foreground data-[state=open]:text-foreground"
              aria-label={intl.formatMessage({
                id: "workspaceSidebar.addProject",
              })}
              data-testid={TID_PROJECT_ADD}
            >
              <Plus className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent align="end" className="min-w-44">
          <DropdownMenuItem onSelect={onOpenFolderFromWorkspaceMenu}>
            <FolderOpen className="size-4" />
            {intl.formatMessage({
              id: "workspace.openFolder",
            })}
          </DropdownMenuItem>
          {onOpenRemoteWorkspace ? (
            <DropdownMenuItem onSelect={onOpenRemoteWorkspace}>
              <Cloud className="size-4" />
              {intl.formatMessage({
                id: "remote.trigger",
              })}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    ),
    [intl, onOpenFolderFromWorkspaceMenu, onOpenRemoteWorkspace],
  );
  // 性能修复：workspaceTaskToolbar 会随 chat streaming 被重复创建并传给远控任务索引。
  // 这里把 render prop 稳定在真正影响工具栏展示的状态上，避免消息流更新污染侧栏任务区。
  const workspaceTaskToolbar = useCallback(() => {
    const zaicodeViewMenu = isZaicodeProductMode() && zaicodeProjectToolsView === "menu";
    // The View menu has the room for the words a narrow sidebar row drops.
    const tabWordClass = cn(
      isZaicodeProductMode() && !zaicodeViewMenu && "hidden @min-[440px]/zsbtools:inline",
    );
    const newGroupButton =
      taskViewMode === "grouped" ? (
        <ControlHintTooltip
          title={workspaceReadOnlyReason ?? intl.formatMessage({ id: "taskGroup.newGroup" })}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="shrink-0 text-foreground-subtle hover:text-foreground"
            aria-label={intl.formatMessage({
              id: "taskGroup.newGroup",
            })}
            disabled={workspaceReadOnly || !createGroupedTaskGroupAction}
            onClick={() => {
              if (!workspaceReadOnly) {
                createGroupedTaskGroupAction?.();
              }
            }}
          >
            <Hash className="size-3.5" />
          </Button>
        </ControlHintTooltip>
      ) : null;
    const filterMenu = showTaskViewFilter ? (
      <DropdownMenu>
        <ControlHintTooltip
          title={intl.formatMessage({
            id: "workspaceSidebar.taskViewOptions",
          })}
        >
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 text-foreground-subtle hover:text-foreground"
              aria-label={intl.formatMessage({
                id: "workspaceSidebar.taskViewOptions",
              })}
            >
              <ListFilter className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent align="end" className="w-48 min-w-48">
          {showWorkspaceViewOptions ? (
            <>
              <DropdownMenuLabel>
                {intl.formatMessage({
                  id: "workspaceSidebar.organize",
                })}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={workspaceTaskViewValue}
                onValueChange={handleWorkspaceTaskViewChange}
              >
                <DropdownMenuRadioItem value="project">
                  <Folder className="size-4" />
                  {intl.formatMessage({
                    id: "workspaceSidebar.viewByWorkspace",
                  })}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="chronological">
                  <Clock3 className="size-4" />
                  {intl.formatMessage({
                    id: "workspaceSidebar.organizeChronologicalList",
                  })}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </>
          ) : null}
          {showWorkspaceViewOptions && showTaskSortOptions ? (
            <DropdownMenuSeparator />
          ) : null}
          {showTaskSortOptions ? (
            <>
              <DropdownMenuLabel>
                {intl.formatMessage({
                  id: "workspaceSidebar.sortBy",
                })}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={taskSortBy}
                onValueChange={(value) => {
                  if (value === "created" || value === "updated") {
                    setTaskSortBy(value);
                  }
                }}
              >
                <DropdownMenuRadioItem value="updated">
                  <MessageCircleCheck className="size-4" />
                  {intl.formatMessage({
                    id: "workspaceSidebar.sortByUpdated",
                  })}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="created">
                  <MessageCirclePlus className="size-4" />
                  {intl.formatMessage({
                    id: "workspaceSidebar.sortByCreated",
                  })}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;
    const archivedToggle = (
      <>
        {showArchivedTasks ? (
          <div
            ref={setArchivedActionsContainer}
            data-testid="archived-tasks-toolbar-actions"
            className="flex shrink-0 items-center"
          />
        ) : null}
        <ControlHintTooltip title={archivedTasksActionLabel}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="shrink-0 text-foreground-subtle hover:text-foreground data-[state=on]:bg-hover data-[state=on]:text-foreground"
            data-state={showArchivedTasks ? "on" : "off"}
            aria-label={archivedTasksActionLabel}
            onClick={() => {
              setShowArchivedTasks((current) => !current);
            }}
          >
            {showArchivedTasks ? <X className="size-3.5" /> : <Archive className="size-3.5" />}
          </Button>
        </ControlHintTooltip>
      </>
    );
    // ZAICODE: at the default 264 px the row needs about 290 px, and the last
    // buttons were cut off (Archived out of sight, SRC-035 again). What does not
    // fit now moves into ⋯: sorting first, the add button last.
    const zaicodeItems: ZaicodeOverflowItem[] = [];
    if (taskViewMode === "workspace") {
      zaicodeItems.push(
        { key: "slots", keep: 3, node: <span className="flex text-ui-xs"><ZaicodeSlotsToggle /></span> },
        { key: "live", keep: 2, node: <span className="flex text-ui-xs"><ZaicodeLiveToggle /></span> },
      );
      if (activePrimaryTaskMode === "main") zaicodeItems.push({ key: "clear-sessions", keep: 1, node: <ZaicodeClearAllSessionsButton /> });
      // T-829: New folder stands beside "add project". The line of its own it had under this
      // row ("Projects … 31") said nothing else the list does not show.
      zaicodeItems.push({ key: "new-folder", keep: 8, node: <ZaicodeNewFolderButton toolbar unfiledCount={zaicodeUnfiledCount} /> });
      zaicodeItems.push({ key: "add-project", keep: 9, node: projectAddMenu });
    }
    if (newGroupButton) zaicodeItems.push({ key: "new-group", keep: 9, node: newGroupButton });
    if (filterMenu) zaicodeItems.push({ key: "filter", keep: 0, node: filterMenu });
    const toggleAllButton = toggleAllTaskGroupsPresentation ? (
      <ControlHintTooltip
        title={intl.formatMessage({
          id: toggleAllTaskGroupsPresentation.messageId,
        })}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0 text-foreground-subtle hover:text-foreground"
          aria-label={intl.formatMessage({
            id: toggleAllTaskGroupsPresentation.messageId,
          })}
          disabled={!toggleAllTaskGroupsPresentation.canToggle}
          onClick={handleToggleAllTaskGroups}
        >
          {toggleAllTaskGroupsPresentation.areAllExpanded ? (
            <Minimize2 className="size-3.5" />
          ) : (
            <Maximize2 className="size-3.5" />
          )}
        </Button>
      </ControlHintTooltip>
    ) : null;
    const viewTabs = (
      <div className="flex min-w-0 shrink-0 items-center gap-1">
        <Tabs
          value={activePrimaryTaskMode}
          onValueChange={handlePrimaryTaskModeChange}
          className="w-fit shrink-0"
          aria-label={intl.formatMessage({
            id: "workspaceSidebar.organize",
          })}
        >
          {/* TabsList 默认横向态是 h-8；这里同步覆盖 variant，避免实际 Radix 横向态把外壳撑高。 */}
          <TabsList
            ref={setPrimaryTaskTabsList}
            className="relative h-7 w-fit overflow-hidden rounded-full bg-surface p-0.5 group-data-horizontal/tabs:h-7"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0.5 left-0 rounded-full bg-background transition-[opacity,transform,width] duration-200 ease-out"
              style={primaryTaskIndicatorStyle}
            />
            <TabsTrigger
              ref={(node) => {
                primaryTaskTabTriggerRefs.current.grouped = node;
              }}
              value="grouped"
              // T-133: a narrow ZAICODE sidebar hides the word; the icon alone had no hint and no accessible name.
              {...(isZaicodeProductMode()
                ? {
                    title: intl.formatMessage({ id: "workspaceSidebar.organizeGrouped" }),
                    "aria-label": intl.formatMessage({ id: "workspaceSidebar.organizeGrouped" }),
                  }
                : {})}
              className="relative z-10 h-6 flex-none gap-1 rounded-full border-transparent bg-transparent py-0 pl-1.5 pr-2 text-ui-sm font-medium text-foreground-subtle transition-colors data-active:border-transparent data-active:bg-transparent data-active:text-foreground data-active:shadow-none dark:data-active:border-transparent dark:data-active:bg-transparent"
            >
              <Hash aria-hidden="true" className="size-3 shrink-0" />
              <span className={tabWordClass}>
                {intl.formatMessage({
                  id: "workspaceSidebar.organizeGrouped",
                })}
              </span>
            </TabsTrigger>
            <TabsTrigger
              ref={(node) => {
                primaryTaskTabTriggerRefs.current.workspace = node;
              }}
              value="workspace"
              {...(isZaicodeProductMode()
                ? {
                    title: intl.formatMessage({ id: "workspaceSidebar.organizeByProject" }),
                    "aria-label": intl.formatMessage({ id: "workspaceSidebar.organizeByProject" }),
                  }
                : {})}
              className="relative z-10 h-6 flex-none gap-1 rounded-full border-transparent bg-transparent py-0 pl-1.5 pr-2 text-ui-sm font-medium text-foreground-subtle transition-colors data-active:border-transparent data-active:bg-transparent data-active:text-foreground data-active:shadow-none dark:data-active:border-transparent dark:data-active:bg-transparent"
            >
              <Folder aria-hidden="true" className="size-3 shrink-0" />
              <span className={tabWordClass}>
                {intl.formatMessage({
                  id: "workspaceSidebar.organizeByProject",
                })}
              </span>
            </TabsTrigger>
            {isZaicodeProductMode() ? (
              <TabsTrigger
                ref={(node) => {
                  primaryTaskTabTriggerRefs.current.main = node;
                }}
                value="main"
                title={intl.formatMessage({ id: "zaicode.sidebarProjects.mainHint" })}
                className="relative z-10 h-6 flex-none gap-1 rounded-full border-transparent bg-transparent py-0 pl-1.5 pr-2 text-ui-sm font-medium text-foreground-subtle transition-colors data-active:border-transparent data-active:bg-transparent data-active:text-foreground data-active:shadow-none dark:data-active:border-transparent dark:data-active:bg-transparent"
                data-zaicode-view-main=""
                onContextMenu={(event) => {
                  // The tab's own left-click stays a view switch; the menu is a second path.
                  event.preventDefault();
                  setZaicodeMainBulkMenuOpen(true);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                  event.preventDefault();
                  setZaicodeMainBulkMenuOpen(true);
                }}
              >
                <span aria-hidden="true" className="text-[10px] leading-none text-[var(--zaicode-highlight,var(--color-warning))]">◆</span>
                <span className={tabWordClass}>MAIN</span>
              </TabsTrigger>
            ) : null}
          </TabsList>
        </Tabs>
        <ZaicodeMainBulkAssignMenu
          open={zaicodeMainBulkMenuOpen}
          onOpenChange={setZaicodeMainBulkMenuOpen}
          tabs={projectWorkspaceTabs}
          sessionGroups={workspaceTaskGroupByKey}
        />
        {zaicodeViewMenu ? null : toggleAllButton}
      </div>
    );
    if (zaicodeViewMenu) {
      // T-802: the same controls, each with its name, behind one button. The way out of the archive and the
      // add button stay on the row: a state that hides the list must show its own exit.
      const word = (id: string) => intl.formatMessage({ id });
      const rowLabels: Record<string, string> = {
        slots: word("zaicode.sidebarBlock.viewRow.slots"),
        live: word("zaicode.sidebarBlock.viewRow.live"),
        "clear-sessions": word("zaicode.sidebarBlock.viewRow.clearSessions"),
        "new-group": word("taskGroup.newGroup"),
        "new-folder": word("zaicode.folderParts.newFolder"),
        filter: word("workspaceSidebar.taskViewOptions"),
      };
      const outside = new Set(["add-project"]);
      return (
        <div className="flex min-w-0 items-center justify-between gap-1 pl-1 pr-3">
          <ZaicodeProjectViewMenu
            open={zaicodeViewMenuOpen}
            onOpenChange={setZaicodeViewMenuOpen}
            current={
              activePrimaryTaskMode === "main"
                ? "MAIN"
                : word(
                    activePrimaryTaskMode === "grouped"
                      ? "workspaceSidebar.organizeGrouped"
                      : "workspaceSidebar.organizeByProject",
                  )
            }
            lead={viewTabs}
            rows={[
              ...zaicodeItems
                .filter((item) => !outside.has(item.key))
                .map((item) => ({ key: item.key, label: rowLabels[item.key] ?? "", control: item.node })),
              ...(toggleAllButton && toggleAllTaskGroupsPresentation
                ? [{ key: "toggle-all", label: word(toggleAllTaskGroupsPresentation.messageId), control: toggleAllButton }]
                : []),
              ...(showArchivedTasks
                ? []
                : [{ key: "archived", label: archivedTasksActionLabel, control: archivedToggle }]),
            ]}
          />
          <div className="flex shrink-0 items-center gap-1">
            {showArchivedTasks ? archivedToggle : null}
            {zaicodeItems.filter((item) => outside.has(item.key)).map((item) => <span key={item.key} className="flex">{item.node}</span>)}
          </div>
        </div>
      );
    }
    return (
      <div className={cn("pl-2.5 pr-3", isZaicodeProductMode() && "@container/zsbtools")}>
        {/* ZAICODE (SRC-035 → SRC-038): one row, never a half-empty second line; a narrow
            sidebar drops the Group / Project / MAIN words and keeps their icons instead.
            The words need about 440 px of row next to the buttons (248 px let them
            push SLOTS, LIVE and + out of the row up to a 420 px sidebar). */}
        <div
          className={cn(
            "flex min-w-0 items-center justify-between gap-x-2 gap-y-1",
            isZaicodeProductMode() ? "flex-nowrap" : "flex-wrap",
          )}
        >
          {viewTabs}
          {isZaicodeProductMode() ? (
            <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-1">
              <ZaicodeOverflowRow className="min-w-0 flex-1 justify-end" items={zaicodeItems} />
              {archivedToggle}
            </div>
          ) : (
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {newGroupButton}
              {filterMenu}
              {archivedToggle}
            </div>
          )}
        </div>
      </div>
    );
  }, [
    activePrimaryTaskMode,
    archivedTasksActionLabel,
    createGroupedTaskGroupAction,
    handlePrimaryTaskModeChange,
    handleToggleAllTaskGroups,
    handleWorkspaceTaskViewChange,
    intl,
    primaryTaskIndicatorStyle,
    projectAddMenu,
    showArchivedTasks,
    showTaskSortOptions,
    showTaskViewFilter,
    showWorkspaceViewOptions,
    taskSortBy,
    taskViewMode,
    toggleAllTaskGroupsPresentation,
    workspaceReadOnly,
    workspaceReadOnlyReason,
    workspaceTaskViewValue,
    zaicodeProjectToolsView,
    zaicodeUnfiledCount,
    zaicodeViewMenuOpen,
  ]);

  // ZAICODE (SRC-043): the project list is the sidebar root, not a movable "Projects"
  // section; the same list and add-project menu also serve the upstream section.
  const projectListContent =
    projectWorkspaceTabs.length === 0 ? (
      <div className="px-3 py-2 text-ui-base text-foreground-subtle">
        {intl.formatMessage({
          id: "workspaceSidebar.noProjects",
        })}
      </div>
    ) : (
      <DndContext
        sensors={workspaceSensors}
        collisionDetection={zaicodeMode ? zaicodeSlotCollision : closestCenter}
        modifiers={[restrictVerticalDragWithinContainer]}
        onDragStart={handleWorkspaceDragStart}
        onDragEnd={handleWorkspaceDragEnd}
        onDragCancel={handleWorkspaceDragCancel}
      >
        {zaicodeSlotDrop.armed && activeWorkspaceDragTab ? (
          <ZaicodeSlotDropPanel
            currentGroup={slotGroupOf(
              zaicodePrefs.groups,
              buildTaskWorkspaceKey(
                activeWorkspaceDragTab.workspacePath,
                activeWorkspaceDragTab.workspaceIdentity,
              ),
              zaicodePrefs.defaultSlot,
            )}
          />
        ) : null}
        {zaicodeMode && zaicodeFolderPlan ? (
          <div className="flex flex-col gap-px pb-1" data-zaicode-folder-strip>
            {zaicodeFolderPlan.folders.filter((view) => !view.unfiled).map((view) => (
              <ZaicodeProjectFolderHeader key={view.folder!.id} folder={view.folder} count={view.count} collapsed={view.collapsed} />
            ))}
            {zaicodeFolders.folders.length > 0 ? (
              <span className="px-1 text-ui-xs text-foreground-subtlest">{intl.formatMessage({ id: "zaicode.sidebarProjects.moveHint" })}</span>
            ) : null}
          </div>
        ) : null}
        <SortableContext
          items={zaicodeOrderedProjectTabs.map((tab) => tab.id)}
          strategy={workspaceVerticalListSortingStrategy}
        >
          {zaicodeRenderSections.map((section) => (
            <Fragment key={section.group ?? "all"}>
              {section.group ? (
                <ZaicodeSlotGroupHeader group={section.group} count={section.projectCount} />
              ) : null}
              <ul
                data-testid={TID_WORKSPACE_LIST}
                className={zaicodeMode && zaicodePrefs.compact ? "pb-0.5" : "space-y-2 pb-4"}
              >
            {section.tabs.map((tab) => {
              const workspaceKey = buildTaskWorkspaceKey(
                tab.workspacePath,
                tab.workspaceIdentity,
              );
              const organizationRow = zaicodeRowPlan.get(tab.id);
              const taskGroup = workspaceTaskGroupByKey.get(workspaceKey);
              const taskLoading =
                workspaceTaskLists.loadingByWorkspaceKey[workspaceKey] ??
                false;

              return (
                <Fragment key={tab.id}>
                {organizationRow?.hidden ? null : (
                <SortableWorkspaceSidebarItem
                  tab={tab}
                  isActiveWorkspace={buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity) === buildTaskWorkspaceKey(workspacePath, workspaceIdentity)}
                  isExpanded={resolveWorkspaceDragExpanded({
                    activeDragId: activeWorkspaceDragId,
                    expanded: expandedWorkspacePaths.has(
                      tab.workspacePath,
                    ),
                    tabId: tab.id,
                  })}
                  activateTab={activateTab}
                  closeTab={closeTab}
                  toggleWorkspaceExpanded={toggleWorkspaceExpanded}
                  onSelectTask={onSelectTask}
                  onStartDraftInWorkspace={onStartDraftInWorkspace}
                  taskItems={
                    taskGroup?.items ?? EMPTY_WORKSPACE_TASK_ITEMS
                  }
                  taskListLoading={taskLoading}
                  taskListHasMore={taskGroup?.hasMore ?? false}
                  taskListHasUnread={taskGroup?.hasUnread ?? false}
                  taskListLiveWorkflowCount={
                    taskGroup?.liveWorkflowCount ?? 0
                  }
                  workspaceKey={workspaceKey}
                  onShowMoreWorkspaceTasks={handleShowMoreWorkspaceTasks}
                  reconnectingRemoteWorkspaceKeys={
                    reconnectingRemoteWorkspaceKeys
                  }
                  remoteWorkspaceErrorByWorkspaceKey={
                    remoteWorkspaceErrorByWorkspaceKey
                  }
                  reconnectingRemoteWorkspaceLogsByWorkspaceKey={
                    reconnectingRemoteWorkspaceLogsByWorkspaceKey
                  }
                  onReconnectRemoteWorkspace={onReconnectRemoteWorkspace}
                  onOpenFileTree={handleOpenWorkspaceFileTree}
                />
                )}
                </Fragment>
              );
            })}
              </ul>
            </Fragment>
          ))}
        </SortableContext>
        {typeof document === "undefined"
          ? null
          : createPortal(
              <DragOverlay>
                {activeWorkspaceDragTab ? (
                  <WorkspaceDragOverlay
                    tab={activeWorkspaceDragTab}
                    width={activeWorkspaceDragWidth}
                  />
                ) : null}
              </DragOverlay>,
              document.body,
            )}
      </DndContext>
    );
  const newTaskButton = (
    <WorkspaceNewTaskTooltip disabledReason={workspaceReadOnlyReason}>
      <NewTaskButtonGroup
        disabled={workspaceReadOnly}
        onCreateTask={() => {
          if (workspaceReadOnly) {
            return;
          }
          if (taskViewMode === "grouped") {
            if (createGroupedTaskDraftAction) {
              createGroupedTaskDraftAction();
              return;
            }
            onCreateTask({ groupedDraftPlacement: { type: "top" } });
            return;
          }
          onCreateTask({ createSource: "project" });
        }}
      />
    </WorkspaceNewTaskTooltip>
  );
  return (
    <aside
      data-testid={TID_SIDEBAR}
      data-zaicode-instant={isZaicodeProductMode() ? "" : undefined}
      // Settings -> Sidebar (SRC-049): text and icon size, applied live.
      data-zaicode-sidebar-scale={zaicodeMode ? zaicodePrefs.iconSize : undefined}
      style={zaicodeMode ? ({ "--zaicode-sb-text": `${zaicodePrefs.textSize}px` } as CSSProperties) : undefined}
      // 这里用设计系统的结构面 token 固定侧栏层级，避免不同合成器把左侧容器混成异常灰块。
      className="flex h-full flex-col overflow-hidden"
    >
      <div className="h-12 [app-region:drag]"></div>
      <div className="relative flex-1 min-h-0 overflow-hidden">
        <div
          className={cn(
            "absolute inset-0 flex min-h-0 flex-col transition-transform duration-200 ease-out",
            isFileTreeOpen && "-translate-x-full pointer-events-none",
          )}
          aria-hidden={isFileTreeOpen}
        >
          {/* ZAICODE：导航块只显示操作员选中的行（默认 New task + ZAICODE），右键编辑；标题栏开关可整体收起。 */}
          {zaicodeMode ? (
            zaicodePrefs.navOpen ? (
              <ZaicodeSidebarNavBlock
                className={cn("px-2", isWindowsDesktop ? "py-2" : "py-3")}
                newTask={newTaskButton}
                onOpenCommandCenter={onOpenCommandCenter}
                searchLabel={intl.formatMessage({ id: "commandCenter.open" })}
                searchShortcut={commandCenterShortcutLabel}
                onOpenAutomations={handleOpenAutomationsMain}
                automationsActive={Boolean(automationsActive)}
                automationsLabel={intl.formatMessage({ id: "workspace.openScheduledSettings" })}
                onOpenPluginStore={handleOpenPluginStoreMain}
                pluginStoreActive={Boolean(pluginStoreActive)}
                pluginsLabel={intl.formatMessage({ id: "workspace.openPluginsSettings" })}
                {...(onOpenZaicode ? { onOpenZaicode } : {})}
                zaicodeActive={Boolean(zaicodeActive)}
                zaicodeLabel={intl.formatMessage({ id: "zaicode.nav.open" })}
              />
            ) : null
          ) : (
          <div className={cn("flex flex-col gap-1 px-2", isWindowsDesktop ? "py-2" : "py-3")}>
            {newTaskButton}
            <Button
              variant="ghost"
              onClick={onOpenCommandCenter}
              data-icon="inline-start"
              size="lg"
              className="w-full justify-start gap-2 text-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <Search className="size-4" />
              <span className="min-w-0 flex-1 truncate text-left">
                {intl.formatMessage({ id: "commandCenter.open" })}
              </span>
              <span className="ml-auto shrink-0 text-ui-xs font-normal text-foreground-subtlest">
                {commandCenterShortcutLabel}
              </span>
            </Button>
            {/* 远程入口展示策略统一走 useRemoteConnectionEntryVisibility，避免与其他入口出现分叉。*/}
            {/* {showRemoteConnectionEntry ? (
              <SSHDialog
                onConnect={onConnectRemote}
                onSelectProject={onSelectRemoteProject}
                onCancelSession={onCancelRemoteProject}
                isWindowsDesktop={isWindowsDesktop}
                triggerVariant="ghost"
                triggerSize="lg"
                triggerClassName="w-full justify-start gap-2 text-foreground hover:bg-surface-hover hover:text-foreground"
                trigger={
                  <>
                    <Cloud className="size-4" />
                    <span>{intl.formatMessage({ id: "remote.trigger" })}</span>
                  </>
                }
              />
            ) : null} */}
            <Button
              variant="ghost"
              onClick={handleOpenAutomationsMain}
              data-icon="inline-start"
              data-testid={TID_AUTOMATIONS_OPEN}
              size="lg"
              aria-pressed={automationsActive}
              className={cn(
                "w-full justify-start gap-2 text-foreground hover:bg-surface-hover hover:text-foreground",
                automationsActive && "bg-selected text-foreground",
              )}
            >
              <CalendarClock className="size-4" />
              {intl.formatMessage({ id: "workspace.openScheduledSettings" })}
            </Button>
            <Button
              variant="ghost"
              onClick={handleOpenPluginStoreMain}
              data-icon="inline-start"
              data-testid="plugin-store-sidebar-open"
              size="lg"
              aria-pressed={pluginStoreActive}
              className={cn(
                "w-full justify-start gap-2 text-foreground hover:bg-surface-hover hover:text-foreground",
                pluginStoreActive && "bg-selected text-foreground",
              )}
            >
              <Blocks className="size-4" />
              {intl.formatMessage({ id: "workspace.openPluginsSettings" })}
            </Button>
            <Button
              variant="ghost"
              onClick={onOpenZaicode}
              data-icon="inline-start"
              data-testid="zaicode-sidebar-open"
              size="lg"
              aria-pressed={zaicodeActive}
              className={cn(
                "w-full justify-start gap-2 text-foreground hover:bg-surface-hover hover:text-foreground",
                zaicodeActive && "bg-selected text-foreground",
              )}
            >
              <ZaicodeIcon slot="nav.zaicode" />
              {intl.formatMessage({ id: "zaicode.nav.open" })}
            </Button>
          </div>
          )}
          {zaicodeMode ? <ZaicodeSessionActionStrip workspaceKey={workspacePath ? resolveWorkspaceKey({ workspacePath, workspaceIdentity }) : ""} /> : null}
          {zaicodeMode ? <ZaicodeEngineBlock /> : null}
          {zaicodeMode ? <ZaicodeSidebarWorkers /> : null}

          {/* ZAICODE (T-802): on a low window a long navigation block scrolls inside itself; the project list keeps room for a project and its sessions. */}
          <div className={cn("relative flex flex-1 flex-col", zaicodeMode ? "min-h-44" : "min-h-0")}>
            <StickyGroupHeaderSlot header={groupedStickyHeader} />
            <div
              ref={workspaceScrollRef}
              className={
                // grouped task 拖拽预览会改变列表高度，禁用 scroll anchoring 避免浏览器自动锚定把 dnd-kit 测量放大成抖动。
                "flex flex-1 min-h-0 flex-col gap-3 overflow-y-auto overflow-x-hidden"
              }
              style={workspaceScrollMaskStyle}
            >
              {workspaceTaskToolbar()}
              {shouldShowPinnedTasks ? (
                // 归档切换主任务区时不应隐藏 pinned。
                // pinned 是全局置顶区，归档态保持置顶区可见。
                <WorkspacePinnedTasksSection
                  workspaceTabs={workspaceTabs}
                  activeWorkspacePath={workspacePath}
                  activeWorkspaceIdentity={workspaceIdentity}
                  activeTaskId={activeTaskId}
                  taskSortBy={taskSortBy}
                  onSelectTask={handleTaskRowSelect}
                  onOpenFileTree={(target) => {
                    setFileTreeTarget(target);
                    setIsFileTreeOpen(true);
                  }}
                />
              ) : null}
              <div className="flex min-h-0 flex-col gap-3 px-2">
                {taskViewMode === "archived" ? (
                  <WorkspaceArchivedTasksFlatSection
                    actionsContainer={archivedActionsContainer}
                    workspaceTabs={workspaceTabs}
                    activeWorkspacePath={workspacePath}
                    activeWorkspaceIdentity={workspaceIdentity}
                    activeTaskId={activeTaskId}
                    sortBy={taskSortBy}
                    onSelectTask={onSelectTask}
                  />
                ) : taskViewMode === "grouped" ? (
                  <WorkspaceGroupedTasksSection
                    workspaceTabs={workspaceTabs}
                    activeWorkspacePath={workspacePath}
                    activeWorkspaceIdentity={workspaceIdentity}
                    activeTaskId={activeTaskId}
                    onSelectTask={onSelectTask}
                    onCreateTask={onCreateTask}
                    onOpenFileTree={(target) => {
                      setFileTreeTarget(target);
                      setIsFileTreeOpen(true);
                    }}
                    onCreateGroupActionChange={handleCreateGroupActionChange}
                    onCreateDraftTaskActionChange={handleCreateDraftTaskActionChange}
                    collapsedGroupIds={collapsedGroupedTaskGroupIds}
                    onGroupedTaskGroupIdsChange={handleGroupedTaskGroupIdsChange}
                    onCollapsedGroupIdsChange={handleCollapsedGroupedTaskGroupIdsChange}
                    onStickyGroupHeaderChange={setGroupedStickyHeader}
                    onOpenAutomations={handleOpenAutomationsMain}
                  />
                ) : taskViewMode === "timeline" ? (
                  <WorkspaceTimelineTasksSection
                    workspaceTabs={workspaceTabs}
                    activeWorkspacePath={workspacePath}
                    activeWorkspaceIdentity={workspaceIdentity}
                    activeTaskId={activeTaskId}
                    taskSortBy={taskSortBy}
                    onSelectTask={handleTaskRowSelect}
                  />
                ) : zaicodeMode ? (
                  // ZAICODE: the projects ARE the root of the sidebar -- no "Projects" title,
                  // nothing to fold or drag; SLOTS / LIVE / + live in the toolbar row above.
                  <div data-testid={TID_PROJECT_SECTION} data-zaicode-project-root="" data-zaicode-help="sidebar">
                    {projectListContent}
                  </div>
                ) : (
                  <DndContext
                    sensors={purposeSectionSensors}
                    collisionDetection={closestCenter}
                    modifiers={[restrictVerticalDragWithinContainer]}
                    onDragEnd={handlePurposeSectionDragEnd}
                  >
                    <SortableContext
                      items={purposeSectionPreferences.sectionOrder}
                      strategy={verticalListSortingStrategy}
                    >
                      <div data-purpose-section-list="true">
                        {purposeSectionPreferences.sectionOrder.map((sectionId) =>
                          sectionId === "projects" ? (
                            <WorkspacePurposeSection
                              key={sectionId}
                              sortableId={sectionId}
                              dragHandleLabel={intl.formatMessage(
                                { id: "workspaceSidebar.reorderSection" },
                                {
                                  section: intl.formatMessage({
                                    id: "workspaceSidebar.projectsSection",
                                  }),
                                },
                              )}
                              title={intl.formatMessage({
                                id: "workspaceSidebar.projectsSection",
                              })}
                              open={purposeSectionPreferences.projectsExpanded}
                              onOpenChange={handleProjectSectionOpenChange}
                              testId={TID_PROJECT_SECTION}
                              action={projectAddMenu}
                            >
                              {projectListContent}
                            </WorkspacePurposeSection>
                          ) : (
                            <WorkspacePurposeSection
                              key={sectionId}
                              sortableId={sectionId}
                              dragHandleLabel={intl.formatMessage(
                                { id: "workspaceSidebar.reorderSection" },
                                {
                                  section: intl.formatMessage({
                                    id: "workspaceSidebar.conversationsSection",
                                  }),
                                },
                              )}
                              title={intl.formatMessage({
                                id: "workspaceSidebar.conversationsSection",
                              })}
                              open={purposeSectionPreferences.conversationsExpanded}
                              onOpenChange={handleConversationSectionOpenChange}
                              testId={TID_CONVERSATION_SECTION}
                              action={
                                <ControlHintTooltip
                                  title={intl.formatMessage({
                                    id: "workspaceSidebar.newConversation",
                                  })}
                                >
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    className="text-foreground-subtle hover:text-foreground"
                                    aria-label={intl.formatMessage({
                                      id: "workspaceSidebar.newConversation",
                                    })}
                                    data-testid={TID_CONVERSATION_NEW_TASK}
                                    onClick={onCreateConversationTask}
                                  >
                                    <MessageCirclePlus className="size-3.5" />
                                  </Button>
                                </ControlHintTooltip>
                              }
                            >
                              <WorkspaceTimelineTasksSection
                                workspaceTabs={conversationWorkspaceTabs}
                                activeWorkspacePath={workspacePath}
                                activeWorkspaceIdentity={workspaceIdentity}
                                activeTaskId={activeTaskId}
                                taskSortBy={taskSortBy}
                                groupByDate={false}
                                // conversation backing workspace 只是内部执行路径；用户文案改成“任务”不改变 purpose 语义。
                                taskRowVariant="default"
                                emptyMessage={
                                  isZaicodeProductMode()
                                    ? "—"
                                    : intl.formatMessage({ id: "workspaceSidebar.noConversations" })
                                }
                                onSelectTask={handleTaskRowSelect}
                              />
                            </WorkspacePurposeSection>
                          ),
                        )}
                      </div>
                    </SortableContext>
                  </DndContext>
                )}
              </div>
            </div>
          </div>

          <WorkspaceSidebarFooter
            className="pr-3"
            theme={theme}
            localeMenuValue={localeMenuValue}
            onLocaleChange={handleLocaleChange}
            onThemeChange={handleThemeChange}
            onSettingsButtonClick={openSettingsTab}
            onUsageClick={openSettingsTab}
            onUpgradeClick={handleOpenCodingPlanUpgrade}
            onLogin={onLogin}
            onLogout={onLogout}
            user={user}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            workspaceRemoteSessionId={workspaceRemoteSessionId}
            activeTaskId={activeTaskId}
            isDesktop={isDesktop}
          />
        </div>
        <div
          className={cn(
            "absolute inset-0 transition-transform duration-200 ease-out",
            isFileTreeOpen ? "translate-x-0" : "translate-x-full pointer-events-none",
          )}
          aria-hidden={!isFileTreeOpen}
        >
          {fileTreeTarget ? (
            <WorkspaceFileTree
              workspacePath={fileTreeTarget.workspacePath}
              workspaceName={fileTreeTarget.workspaceName}
              workspaceIdentity={fileTreeTarget.workspaceIdentity}
              workspaceRemoteSessionId={fileTreeTarget.workspaceRemoteSessionId}
              revealPath={fileTreeTarget.revealPath}
              temporaryExternalDirectory={fileTreeTarget.temporaryExternalDirectory}
              canOpenLocalFileManager={isDesktop}
              activePreviewPath={activePreviewPath}
              onClose={() => setIsFileTreeOpen(false)}
              onOpenBrowserUrl={isDesktop ? onOpenBrowserUrl : undefined}
              onOpenPreview={(source) => {
                // 文件树可以查看非当前 workspace 的文件。
                // 预览 source 携带 workspace 作用域，PreviewPane 才能用正确 host 读取远程文件；
                // 同时不切换当前 workspace，避免"Add to chat"丢给错误的 composer。
                onOpenCodeViewer?.({
                  ...source,
                  workspacePath: fileTreeTarget.workspacePath,
                  workspaceIdentity: fileTreeTarget.workspaceIdentity,
                  workspaceRemoteSessionId: fileTreeTarget.workspaceRemoteSessionId,
                });
              }}
            />
          ) : null}
        </div>
      </div>
    </aside>
  );
});
