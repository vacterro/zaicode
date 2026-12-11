import type { ZCodeTaskMeta } from "@zcode/shared";
import { areTaskListItemsEquivalent as taskItemsEquivalent } from "@/v4/taskListItemStabilization.js";

type WorkspaceTaskListVersionEntry = readonly [workspaceKey: string, version: number];

interface WorkspaceRemoteSessionSignatureEntry {
  workspaceKey: string;
  remoteSessionId?: string;
  ready: boolean;
}

function sortByWorkspaceKey<T extends { workspaceKey: string }>(entries: ReadonlyArray<T>): T[] {
  return [...entries].sort((left, right) => left.workspaceKey.localeCompare(right.workspaceKey));
}

export function buildWorkspaceTaskListVersionSignature(
  entries: ReadonlyArray<WorkspaceTaskListVersionEntry>,
): string {
  return JSON.stringify([...entries].sort(([left], [right]) => left.localeCompare(right)));
}

export function buildWorkspaceRemoteSessionSignature(
  entries: ReadonlyArray<WorkspaceRemoteSessionSignatureEntry>,
): string {
  return sortByWorkspaceKey(entries)
    .map((entry) => `${entry.workspaceKey}:${entry.remoteSessionId ?? "base"}:${entry.ready}`)
    .join("|");
}

export function areTaskListItemsEquivalent(left: ZCodeTaskMeta[], right: ZCodeTaskMeta[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  // 租约和 ownership denial 不推进 progress 时间；忽略 activity 会吞掉真实 heartbeat。
  return left.every((leftTask, index) => taskItemsEquivalent(leftTask, right[index]!));
}

interface PendingWorkspaceTaskQuery {
  workspaceKey: string;
  queryKey: string;
}

/**
 * Which workspace task lists to refresh in the next round.
 *
 * Cold start loads the active workspace first, so its model state is not competing with every
 * historical workspace. Once the active workspace has a list, a stale active list refreshes
 * together with the others: while a session runs in the active project its list turns stale on
 * every activity change, and "active first" then starved every other project -- their working
 * badge appeared only after switching to them (T-136 / SRC-100).
 */
export function selectPendingWorkspaceTaskQueries<T extends PendingWorkspaceTaskQuery>(
  queryConfigs: ReadonlyArray<T>,
  resultsByQueryKey: Readonly<Record<string, { stale?: boolean } | null | undefined>>,
  activeWorkspaceKey: string,
): T[] {
  const pending = queryConfigs.filter((config) => {
    const cachedResult = resultsByQueryKey[config.queryKey];
    return cachedResult == null || cachedResult.stale === true;
  });
  const activeColdStart = pending.filter(
    (config) =>
      config.workspaceKey === activeWorkspaceKey && resultsByQueryKey[config.queryKey] == null,
  );
  return activeColdStart.length > 0 ? activeColdStart : pending;
}

/**
 * Which workspaces still need the blocking "Loading tasks…" state.
 *
 * Only a workspace that has never completed its first hydration is blocking. An empty list
 * is legitimate committed data: once it has been loaded, every later round is a background
 * refresh (stale-while-revalidate) and must not blank or re-spin the row. A workspace whose
 * identity changed gets a new workspaceKey, which is not in the hydrated set, so it may
 * legitimately load again.
 */
export function selectBlockingWorkspaceKeys<T extends PendingWorkspaceTaskQuery>(params: {
  pendingConfigs: ReadonlyArray<T>;
  resultsByQueryKey: Readonly<Record<string, unknown>>;
  hydratedWorkspaceKeys: ReadonlySet<string>;
  previousGroupOf: (
    workspaceKey: string,
  ) => { items: readonly unknown[]; total: number } | undefined;
}): string[] {
  return params.pendingConfigs
    .filter((config) => {
      if (params.hydratedWorkspaceKeys.has(config.workspaceKey)) {
        return false;
      }
      if (params.resultsByQueryKey[config.queryKey] != null) {
        return false;
      }
      const previousGroup = params.previousGroupOf(config.workspaceKey);
      return !previousGroup || (previousGroup.items.length === 0 && previousGroup.total === 0);
    })
    .map((config) => config.workspaceKey);
}
