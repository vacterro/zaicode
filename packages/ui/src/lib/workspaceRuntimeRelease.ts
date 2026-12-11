import type { IZCodeTaskService } from "@zcode/services";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { WorkspaceZCodeUIState } from "@/store/zcodeSessionStore.js";
import { logger } from "@/logger.js";

/** Runtime statuses that mean an agent turn is still being produced. */
const BUSY_RUNTIME_STATUSES = new Set<string>(["creating", "restoring", "streaming"]);

/**
 * Does this workspace still have work whose agent process must stay alive?
 *
 * Leaving a workspace used to keep its runtime for any selected task, so every
 * workspace visited once held its `app-server` (and the MCP children under it)
 * for the rest of the app session: 15 tabs, ~5 GB. A selected task that is not
 * producing a turn and has no running background job is idle, and its runtime
 * restarts transparently on the next message, so it must not pin the process.
 *
 * Names the three things that really cannot survive a reclaim:
 *   * a turn being created, restored or streamed (any task in the workspace),
 *   * a background bash/agent job still running under that runtime,
 *   * a draft session that is being created before it has an id.
 */
export function workspaceRuntimeHasLiveWork(
  workspaceState: Pick<
    WorkspaceZCodeUIState,
    "activeTaskId" | "draftRuntime" | "taskRuntimeByTaskId"
  >,
): boolean {
  if (
    !workspaceState.activeTaskId &&
    BUSY_RUNTIME_STATUSES.has(workspaceState.draftRuntime?.status ?? "")
  ) {
    return true;
  }
  for (const runtimeState of Object.values(workspaceState.taskRuntimeByTaskId ?? {})) {
    if (BUSY_RUNTIME_STATUSES.has(runtimeState?.status ?? "")) {
      return true;
    }
    for (const control of runtimeState?.backgroundTaskControls ?? []) {
      if (control.status === "running" || control.status === "pending") {
        return true;
      }
    }
  }
  return false;
}

export function releaseWorkspaceRuntimeAfterProjectRemoval({
  tab,
  zcodeTaskService,
}: {
  tab: Pick<WorkspaceTabState, "workspacePath" | "workspaceIdentity">;
  zcodeTaskService: Pick<IZCodeTaskService, "releaseWorkspacePreparation">;
}): void {
  const workspaceIdentity = tab.workspaceIdentity?.trim() || undefined;
  void zcodeTaskService
    .releaseWorkspacePreparation({
      workspacePath: tab.workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    })
    .catch((error: unknown) => {
      // Windows 会把 Agent/终端子进程 cwd 视为目录占用；移除项目必须主动释放 runtime。
      // 释放失败不能回滚 UI 移除，只记录 workspace key 方便定位残留进程。
      logger.error("[WorkspaceSidebarItem] 移除 workspace 后释放 runtime 失败", {
        workspaceKey: workspaceIdentity ?? tab.workspacePath,
        error,
      });
    });
}
