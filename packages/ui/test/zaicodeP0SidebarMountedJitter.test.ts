// T-577 / SRC-427 — the recorded sidebar jitter is a layout event: while an
// expanded empty project refreshes, TaskList used to insert an in-flow
// TaskListLoadingHint and push every following project row down, then remove it
// and pull them back. These checks mount the REAL TaskList component and drive
// the real task-query store; no hand-built list of divs stands in for the
// product branch.
//
// The packaged 34-project desktop run remains the operator acceptance step.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { Window } from "happy-dom";

// TaskList reaches an image asset import, which plain tsx cannot load. Register the
// asset rule before the dynamic component imports below so the real component mounts.
register("./support/imageAssetLoader.mjs", import.meta.url);

type Win = InstanceType<typeof Window>;

function installDom(): Win {
  const win = new Window({ url: "http://localhost" });
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    CustomEvent: win.CustomEvent,
    customElements: win.customElements,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: win.navigator,
  });
  return win;
}

const noopAsync = async () => null;

async function mountTaskList(win: Win, options: { loading: boolean; suppress: boolean }) {
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { TaskList } = await import("../src/TaskList.js");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host);
  root.render(
    React.createElement(
      ZCodeIntlProvider,
      { initialLocale: "en-US" },
      React.createElement(
        TabStoreProvider,
        null,
        React.createElement(TaskList, {
          workspacePath: "V:/projects/_SAIPEN",
          tasks: [],
          activeTaskId: null,
          onSelectTask: () => {},
          showCreateButton: false,
          showFooter: false,
          showEmptyState: false,
          loading: options.loading,
          suppressLoadingHint: options.suppress,
          onRenameTask: noopAsync,
          onSetTaskPinned: noopAsync,
          onArchiveTask: noopAsync,
          onSetTaskUnread: noopAsync,
        }),
      ),
    ),
  );
  // React's concurrent render is scheduled, not synchronous; a fixed sleep is a
  // race under a loaded suite. Poll for the commit with a bound instead. The
  // suppressed case asserts an ABSENCE, so poll for any committed DOM node.
  const deadline = Date.now() + 2_000;
  while (host.childNodes.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { root, host };
}

test("T-577 mounted TaskList: suppression removes the in-flow loading row", async () => {
  const win = installDom();
  const unsuppressed = await mountTaskList(win, { loading: true, suppress: false });
  const unsuppressedText = win.document.body.textContent ?? "";
  assert.match(
    unsuppressedText,
    /Loading tasks\.\.\./,
    "the old branch inserts a real loading row when it is not suppressed",
  );
  unsuppressed.root.unmount();

  const suppressed = await mountTaskList(win, { loading: true, suppress: true });
  const suppressedText = win.document.body.textContent ?? "";
  assert.doesNotMatch(
    suppressedText,
    /Loading tasks\.\.\./,
    "the sidebar path must not insert any loading row into the expanded list",
  );
  suppressed.root.unmount();
  win.happyDOM.cancelAsync();
});

test("T-577 34 mounted lists: 120 loading toggles insert zero loading rows", async () => {
  const win = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { TaskList } = await import("../src/TaskList.js");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host);

  const list = (loading: boolean, index: number) =>
    React.createElement(TaskList, {
      key: `workspace-${index}`,
      workspacePath: `V:/projects/project-${String(index).padStart(2, "0")}`,
      tasks: [],
      activeTaskId: null,
      onSelectTask: () => {},
      showCreateButton: false,
      showFooter: false,
      showEmptyState: false,
      loading,
      suppressLoadingHint: true,
      onRenameTask: noopAsync,
      onSetTaskPinned: noopAsync,
      onArchiveTask: noopAsync,
      onSetTaskUnread: noopAsync,
    });

  for (let tick = 0; tick < 120; tick += 1) {
    root.render(
      React.createElement(
        ZCodeIntlProvider,
        { initialLocale: "en-US" },
        React.createElement(
          TabStoreProvider,
          null,
          React.createElement(
            "div",
            { "data-sidebar-rows": "" },
            Array.from({ length: 34 }, (_, index) =>
              list(index === 0 ? tick % 2 === 0 : false, index),
            ),
          ),
        ),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.doesNotMatch(
      win.document.body.textContent ?? "",
      /Loading tasks\.\.\./,
      `tick ${tick}: no expanded project may insert a loading row`,
    );
  }
  root.unmount();
  win.happyDOM.cancelAsync();
});

test("T-577 hydration survives remount and query-key churn", async () => {
  const { useTaskQueryCacheStore } = await import("../src/store/taskQueryCacheStore.js");
  const { selectBlockingWorkspaceKeys } = await import(
    "../src/hooks/workspaceTaskListRefreshSignatures.js"
  );
  const store = useTaskQueryCacheStore.getState();
  store.clearAll();

  const workspaceKey = "V:/projects/_SAIPEN";
  store.setQueryResult({
    queryKey: "workspace::old::_SAIPEN::version=1",
    descriptor: {
      kind: "workspace",
      sortBy: "updated",
      search: "",
      expanded: false,
      visibleLimit: 5,
      workspaceKeys: [workspaceKey],
    },
    items: [],
    total: 0,
    hasMore: false,
  });
  useTaskQueryCacheStore.getState().markWorkspaceHydrated(workspaceKey);

  // A remount starts with no local ref. The version also changed, so the new
  // query key has no cached result; the workspace still must not be blocking.
  const remounted = useTaskQueryCacheStore.getState();
  const hydrated = new Set(Object.keys(remounted.hydratedWorkspaceKeys));
  const pending = [
    { workspaceKey, queryKey: "workspace::new::_SAIPEN::version=2" },
    { workspaceKey: "V:/projects/never-loaded", queryKey: "workspace::new::never::version=2" },
  ];
  assert.deepEqual(
    selectBlockingWorkspaceKeys({
      pendingConfigs: pending,
      resultsByQueryKey: {},
      hydratedWorkspaceKeys: hydrated,
      previousGroupOf: () => undefined,
    }),
    ["V:/projects/never-loaded"],
    "a remounted hydrated empty project is stale-refreshing, not cold loading",
  );

  // 34 projects, 120 version bumps: hydration is a durable property, not a
  // property of the current query key.
  for (let index = 0; index < 34; index += 1) {
    useTaskQueryCacheStore
      .getState()
      .markWorkspaceHydrated(`V:/projects/project-${String(index).padStart(2, "0")}`);
  }
  for (let round = 0; round < 120; round += 1) {
    const current = new Set(
      Object.keys(useTaskQueryCacheStore.getState().hydratedWorkspaceKeys),
    );
    const configs = Array.from({ length: 34 }, (_, index) => ({
      workspaceKey: `V:/projects/project-${String(index).padStart(2, "0")}`,
      queryKey: `workspace::round=${round}::project=${index}`,
    }));
    assert.deepEqual(
      selectBlockingWorkspaceKeys({
        pendingConfigs: configs,
        resultsByQueryKey: {},
        hydratedWorkspaceKeys: current,
        previousGroupOf: () => undefined,
      }),
      [],
      `round ${round}: no hydrated workspace may re-enter blocking loading`,
    );
  }
  useTaskQueryCacheStore.getState().clearAll();
});

test("T-577 sidebar wiring: the fixed header owns the loading state", () => {
  const source = (path: string): string =>
    readFileSync(join(import.meta.dirname, "../src", path), "utf8").replace(/\r\n/g, "\n");
  const item = source("WorkspaceSidebarItem.tsx");
  const taskList = source("TaskList.tsx");

  assert.match(
    item,
    /data-zaicode-task-list-loading/,
    "the sidebar renders loading inside the fixed-height project header",
  );
  assert.match(
    item,
    /loading=\{taskListLoading\}\s*\n\s*suppressLoadingHint/,
    "the sidebar must suppress the in-flow loading row",
  );
  assert.match(
    taskList,
    /visibleSourceTasks\.length === 0 && !suppressLoadingHint/,
    "TaskList gates the in-flow hint on the caller's suppression flag",
  );
});
