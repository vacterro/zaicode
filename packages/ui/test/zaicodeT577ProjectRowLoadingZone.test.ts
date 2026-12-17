// T-577 / SRC-427 — the recorded defect is a LAYOUT event in the project row: while an
// expanded project refreshes, the old TaskList branch inserted an in-flow
// `TaskListLoadingHint` inside the expanded list and pushed every following project row
// down, then removed it and pulled them back ("loading tasks flash"). The repair moved the
// spinner into the row's fixed-height status cluster and suppressed the in-flow hint.
//
// `zaicodeP0SidebarMountedJitter.test.ts` already mounts the real TaskList 34 times and
// drives 120 loading toggles. This file closes the row-level half: it mounts the REAL
// `WorkspaceSidebarItem` with happy-dom (already a devDependency) and proves that toggling
// `taskListLoading` adds the spinner to the row header zone and never grows the expanded
// list subtree — the only in-flow way a refresh can change the row's height.
//
// happy-dom has no layout engine, so "height did not change" is asserted as the structural
// invariant that causes it: the expanded list's element count and its direct children stay
// constant across every toggle while the spinner appears and disappears outside it.

import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";

// The sidebar row reaches an image asset import through ZaicodeWorkingIcon.
register("./support/imageAssetLoader.mjs", import.meta.url);

// The ZAICODE compact row zone (where the loading spinner lives) only mounts
// in ZAICODE product mode; the same env pin T-136 uses.
type Globals = typeof globalThis & { __ZAICODE_PRODUCT_MODE__?: boolean };
const globals = globalThis as Globals;
let savedMode: boolean | undefined;
beforeEach(() => {
  savedMode = globals.__ZAICODE_PRODUCT_MODE__;
  globals.__ZAICODE_PRODUCT_MODE__ = true;
});
afterEach(() => {
  if (savedMode === undefined) delete globals.__ZAICODE_PRODUCT_MODE__;
  else globals.__ZAICODE_PRODUCT_MODE__ = savedMode;
});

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
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: win.navigator });
  return win;
}

const noop = () => {};
const WORKSPACE_PATH = "V:/projects/project-00";

/** The sidebar reads services only through callbacks and feature flags; the flags stay false. */
const SERVICES_STUB = {
  zcodeTaskService: undefined,
  zcodeAgentService: undefined,
  fileService: undefined,
  skillSyncService: undefined,
  settingService: { get: async () => ({}) },
};

async function renderRow(root: { render: (node: unknown) => void }, loading: boolean) {
  const React = await import("react");
  const { WorkspaceSidebarItem } = await import("../src/WorkspaceSidebarItem.js");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TooltipProvider } = await import("@radix-ui/react-tooltip");

  root.render(
    React.createElement(
      TooltipProvider,
      { delayDuration: 0 },
      React.createElement(
        PlatformProvider,
        // The row never performs a platform action in this scenario.
        { platform: {} },
        React.createElement(
          ServiceProvider,
          { services: SERVICES_STUB },
          React.createElement(
            TabStoreProvider,
            null,
            React.createElement(ZCodeIntlProvider, { initialLocale: "en-US" },
              React.createElement(WorkspaceSidebarItem, {
                tab: { id: "workspace-project-00", kind: "workspace", workspacePath: WORKSPACE_PATH, label: "project-00" },
                isActiveWorkspace: false,
                isExpanded: true,
                activateTab: noop,
                closeTab: noop,
                toggleWorkspaceExpanded: noop,
                onSelectTask: noop,
                onStartDraftInWorkspace: noop,
                taskItems: [],
                taskListLoading: loading,
                taskListHasMore: false,
                onShowMoreTasks: noop,
                reconnectingRemoteWorkspaceKeys: [],
                remoteWorkspaceErrorByWorkspaceKey: {},
                reconnectingRemoteWorkspaceLogsByWorkspaceKey: {},
                onReconnectRemoteWorkspace: async () => {},
              }),
            ),
          ),
        ),
      ),
    ),
  );
  // One macrotask lets React commit and the row's effects settle. Under a loaded full
  // suite the commit can take longer than that (the gate once saw no row at all), so
  // wait for this render's state -- the list, and the spinner exactly while loading --
  // up to a bound; on timeout the test's own assertions report what is missing.
  await new Promise((resolve) => setTimeout(resolve, 40));
  const doc = (globalThis as { document?: { querySelector: (selector: string) => unknown } }).document;
  const settled = () =>
    Boolean(doc?.querySelector('[data-testid="task-list"]')) &&
    Boolean(doc?.querySelector("[data-zaicode-task-list-loading]")) === loading;
  for (const deadline = Date.now() + 5_000; !settled() && Date.now() < deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function mountRow(win: Win, loading: boolean) {
  const { createRoot } = await import("react-dom/client");
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host);
  await renderRow(root, loading);
  return root;
}

function expandedList(win: Win): Element {
  const list = win.document.querySelector('[data-testid="task-list"]');
  assert.ok(list, "the expanded row renders its real task list");
  return list;
}

function spinner(win: Win): Element | null {
  return win.document.querySelector("[data-zaicode-task-list-loading]");
}

test("T-577 project row: the loading spinner lives outside the expanded list", async (t) => {
  const win = installDom();
  const root = await mountRow(win, true);
  // Cleanup must run even when an assertion fails: a leaked happy-dom async
  // queue keeps the test process alive forever and stalls the whole suite.
  t.after(() => {
    root.unmount();
    win.happyDOM.cancelAsync();
  });
  const zone = spinner(win);
  assert.ok(zone, "a refreshing project row shows the loading spinner");
  assert.equal(
    expandedList(win).contains(zone),
    false,
    "the spinner must not be a child of the expanded list; an in-flow hint is what moved following rows",
  );
});

test("T-577 project row: 120 loading toggles never grow the expanded list subtree", async (t) => {
  const win = installDom();
  const root = await mountRow(win, false);
  t.after(() => {
    root.unmount();
    win.happyDOM.cancelAsync();
  });
  const list = expandedList(win);
  const baseline = {
    elements: list.querySelectorAll("*").length,
    directChildren: list.children.length,
  };
  assert.ok(baseline.elements > 0, "the list has rendered content to measure");

  for (let tick = 0; tick < 120; tick += 1) {
    const loading = tick % 2 === 0;
    await renderRow(root, loading);
    const current = expandedList(win);
    assert.equal(
      current.querySelectorAll("*").length,
      baseline.elements,
      `tick ${tick}: toggling loading must not add or remove list nodes (an in-flow height change)`,
    );
    assert.equal(
      current.children.length,
      baseline.directChildren,
      `tick ${tick}: the list keeps its direct children`,
    );
    assert.equal(
      Boolean(spinner(win)),
      loading,
      `tick ${tick}: the spinner appears exactly while the row refreshes`,
    );
  }
});
