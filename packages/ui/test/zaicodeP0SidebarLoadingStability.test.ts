import assert from "node:assert/strict";
import test from "node:test";
import type { TaskListCacheDescriptor } from "../src/lib/taskQueryCache.js";
import {
  ZAICODE_QUERY_CACHE_RETENTION,
} from "../src/store/recordFirstTouchRetention.js";
import { useTaskQueryCacheStore } from "../src/store/taskQueryCacheStore.js";
import {
  selectBlockingWorkspaceKeys,
  selectPendingWorkspaceTaskQueries,
} from "../src/hooks/workspaceTaskListRefreshSignatures.js";
import {
  buildWorkspaceTaskListDisplayGroups,
  type WorkspaceTaskListGroup,
} from "../src/hooks/workspaceTaskListDisplayGroups.js";

/**
 * P0 sidebar stability: 33 mounted projects must keep their list results resident, and an
 * already-loaded empty project must not re-enter "Loading tasks…" during background refresh.
 */

const WORKSPACE_COUNT = 33;

interface SidebarQuery {
  workspaceKey: string;
  queryKey: string;
  descriptor: TaskListCacheDescriptor;
}

function sidebarQuery(index: number): SidebarQuery {
  const workspaceKey = `V:/projects/project-${String(index).padStart(2, "0")}`;
  const sortBy = "updated" as const;
  const descriptor: TaskListCacheDescriptor = {
    kind: "workspace",
    sortBy,
    search: "",
    expanded: false,
    visibleLimit: 5,
    workspaceKeys: [workspaceKey],
  };
  return {
    workspaceKey,
    queryKey: `workspace::${sortBy}::collapsed::limit=5::search=::workspaces=${workspaceKey}::version=0`,
    descriptor,
  };
}

const SIDEBAR_QUERIES = Array.from({ length: WORKSPACE_COUNT }, (_, index) => sidebarQuery(index));

function writeRound(round: number): void {
  useTaskQueryCacheStore.getState().setQueryResults(
    SIDEBAR_QUERIES.map((query, index) => ({
      queryKey: query.queryKey,
      descriptor: query.descriptor,
      items: [],
      // Vary the total so every round is a real commit, not an equivalence short-circuit.
      total: index % 4 === 0 ? 0 : round,
      hasMore: false,
    })),
  );
}

test("33 mounted workspaces stay resident through 120 background refreshes", () => {
  const store = useTaskQueryCacheStore.getState();
  store.clearAll();
  store.setPinnedQueryKeys(SIDEBAR_QUERIES.map((query) => query.queryKey));

  for (let round = 0; round < 120; round += 1) {
    writeRound(round);
    const results = useTaskQueryCacheStore.getState().resultsByQueryKey;
    for (const query of SIDEBAR_QUERIES) {
      assert.ok(results[query.queryKey], `round ${round}: ${query.workspaceKey} was evicted`);
    }
  }

  // Half the projects are empty; their committed empty result is legitimate data.
  const results = useTaskQueryCacheStore.getState().resultsByQueryKey;
  for (const query of SIDEBAR_QUERIES.filter((_, index) => index % 4 === 0)) {
    assert.equal(results[query.queryKey]?.taskKeys.length, 0);
    assert.equal(results[query.queryKey]?.total, 0);
  }
});

test("a flood of search shapes cannot evict a mounted workspace", () => {
  const store = useTaskQueryCacheStore.getState();
  store.clearAll();
  store.setPinnedQueryKeys(SIDEBAR_QUERIES.map((query) => query.queryKey));
  writeRound(0);

  for (let search = 0; search < 500; search += 1) {
    const queryKey = `timeline::updated::collapsed::limit=5::search=needle-${search}::workspaces=`;
    useTaskQueryCacheStore.getState().setQueryResult({
      queryKey,
      descriptor: {
        kind: "timeline",
        sortBy: "updated",
        search: `needle-${search}`,
        expanded: false,
        visibleLimit: 5,
        workspaceKeys: [],
      },
      items: [],
      total: 0,
      hasMore: false,
    });
  }

  const results = useTaskQueryCacheStore.getState().resultsByQueryKey;
  for (const query of SIDEBAR_QUERIES) {
    assert.ok(results[query.queryKey], `${query.workspaceKey} was evicted by search shapes`);
  }
  const transientKeys = Object.keys(results).filter((key) => key.includes("::search=needle-"));
  assert.equal(transientKeys.length, ZAICODE_QUERY_CACHE_RETENTION);
});

test("only a never-hydrated workspace is blocking; a loaded empty list never re-spins", () => {
  const pending = SIDEBAR_QUERIES.slice(0, 2);
  const noGroup = () => undefined;

  assert.deepEqual(
    selectBlockingWorkspaceKeys({
      pendingConfigs: pending,
      resultsByQueryKey: {},
      hydratedWorkspaceKeys: new Set(),
      previousGroupOf: noGroup,
    }),
    pending.map((query) => query.workspaceKey),
    "cold start must show the initial loading state",
  );

  const hydrated = new Set([pending[0]!.workspaceKey]);
  assert.deepEqual(
    selectBlockingWorkspaceKeys({
      pendingConfigs: pending,
      // The result was evicted or is being recomputed; the workspace was still loaded.
      resultsByQueryKey: {},
      hydratedWorkspaceKeys: hydrated,
      previousGroupOf: (workspaceKey) =>
        workspaceKey === pending[0]!.workspaceKey ? { items: [], total: 0 } : undefined,
    }),
    [pending[1]!.workspaceKey],
    "an empty previously loaded project is not loading; the never-loaded one still is",
  );

  // A real workspace identity change produces a new workspaceKey, which may load again.
  const identityChange = {
    workspaceKey: "V:/projects/project-00::ssh://host",
    queryKey: "q-identity-change",
  };
  assert.deepEqual(
    selectBlockingWorkspaceKeys({
      pendingConfigs: [identityChange],
      resultsByQueryKey: {},
      hydratedWorkspaceKeys: hydrated,
      previousGroupOf: noGroup,
    }),
    [identityChange.workspaceKey],
  );
});

test("an empty workspace group keeps its snapshot across refreshes", () => {
  const previousGroups = new Map<string, WorkspaceTaskListGroup>();
  const build = (refresh: number) => {
    const resultsByQueryKey = Object.fromEntries(
      SIDEBAR_QUERIES.map((query, index) => [
        query.queryKey,
        {
          descriptor: query.descriptor,
          taskKeys: [],
          total: index % 2 === 0 ? 0 : refresh,
          hasMore: false,
          fetchedAt: refresh,
          invalidationVersion: 0,
          stale: false,
          partial: false,
          loadingShardKeys: [],
          failedShardKeys: [],
        },
      ]),
    );
    const result = buildWorkspaceTaskListDisplayGroups({
      queryConfigs: SIDEBAR_QUERIES.map((query) => ({
        scope: { workspacePath: query.workspaceKey },
        workspaceKey: query.workspaceKey,
        visibleLimit: 5,
        queryKey: query.queryKey,
      })),
      resultsByQueryKey,
      taskMetaByEntityKey: {},
      taskUnreadOverlayByEntityKey: {},
      optimisticTaskOverlayByWorkspaceKey: new Map(),
      previousGroupsByWorkspaceKey: previousGroups,
      sortBy: "updated",
    });
    previousGroups.clear();
    for (const [key, value] of result.cache) previousGroups.set(key, value);
    return result.groups;
  };

  const first = build(0);
  const second = build(1);
  assert.equal(second.length, WORKSPACE_COUNT);
  for (let index = 0; index < WORKSPACE_COUNT; index += 2) {
    assert.equal(
      second[index],
      first[index],
      `empty workspace ${index} rebuilt its group instead of reusing the snapshot`,
    );
    assert.deepEqual(second[index]!.items, []);
  }
});

test("a 120-update stream converges to no pending work instead of looping", () => {
  const activeWorkspaceKey = SIDEBAR_QUERIES[0]!.workspaceKey;
  let resultsByQueryKey: Record<string, { stale?: boolean }> = Object.fromEntries(
    SIDEBAR_QUERIES.map((query) => [query.queryKey, { stale: false }]),
  );

  for (let update = 0; update < 120; update += 1) {
    const changed = SIDEBAR_QUERIES[update % WORKSPACE_COUNT]!;
    resultsByQueryKey = {
      ...resultsByQueryKey,
      [changed.queryKey]: { stale: true },
    };
    const pending = selectPendingWorkspaceTaskQueries(
      SIDEBAR_QUERIES,
      resultsByQueryKey,
      activeWorkspaceKey,
    );
    assert.deepEqual(
      pending.map((query) => query.workspaceKey),
      [changed.workspaceKey],
      `update ${update}: exactly the changed workspace must refresh`,
    );

    // The refresh commits a fresh result for the changed workspace.
    resultsByQueryKey = {
      ...resultsByQueryKey,
      [changed.queryKey]: { stale: false },
    };
    assert.deepEqual(
      selectPendingWorkspaceTaskQueries(
        SIDEBAR_QUERIES,
        resultsByQueryKey,
        activeWorkspaceKey,
      ),
      [],
      `update ${update}: a committed result must stop the refresh loop`,
    );
  }
});

test("pinning is a set operation with a stable reference when nothing changed", () => {
  const store = useTaskQueryCacheStore.getState();
  store.setPinnedQueryKeys(["q-a", "q-b"]);
  const first = useTaskQueryCacheStore.getState().pinnedQueryKeys;
  useTaskQueryCacheStore.getState().setPinnedQueryKeys(["q-b", "q-a"]);
  assert.equal(useTaskQueryCacheStore.getState().pinnedQueryKeys, first);
  useTaskQueryCacheStore.getState().setPinnedQueryKeys(["q-b"]);
  assert.deepEqual(Object.keys(useTaskQueryCacheStore.getState().pinnedQueryKeys), ["q-b"]);
});
