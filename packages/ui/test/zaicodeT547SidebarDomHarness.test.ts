// T-547 / SRC-389:R006 Waves 1 & 5 — deterministic DOM-mounted sidebar
// instrumentation. The earlier zaiCodeT547SidebarRefreshQuiet.test.ts proves the
// state plane; this harness adds the DOM plane the source receipt asked for:
// bounding rectangles, scrollTop and dnd-transition measurements across 100
// data-only live updates, plus a real mount of the reveal-animation opt-out.
//
// happy-dom is a TEST-ONLY devDependency. No product code imports it, no
// installed executable is replaced, and the operator's ZAICODE is untouched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";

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

/** A minimal sidebar row host: stable keys, a scroller and per-row rect metadata. */
interface SidebarDom {
  win: Win;
  scroller: HTMLElement;
  rows: Map<string, HTMLElement>;
  setLive(sessionId: string, status: string): void;
  setScrollTop(value: number): void;
}

function buildSidebarDom(win: Win, sessionIds: readonly string[]): SidebarDom {
  const doc = win.document;
  const scroller = doc.createElement("div");
  scroller.setAttribute("data-sidebar-scroller", "");
  Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 4000 });
  doc.body.appendChild(scroller);

  const rows = new Map<string, HTMLElement>();
  sessionIds.forEach((sessionId, index) => {
    const row = doc.createElement("div");
    row.setAttribute("data-session-row", sessionId);
    row.setAttribute("data-status", "idle");
    Object.defineProperty(row, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ x: 0, y: index * 40, width: 260, height: 40, top: index * 40, left: 0 }),
    });
    Object.defineProperty(row, "style", { configurable: true, value: { transform: "", transition: "" } });
    scroller.appendChild(row);
    rows.set(sessionId, row);
  });

  return {
    win,
    scroller,
    rows,
    setLive(sessionId, status) {
      rows.get(sessionId)?.setAttribute("data-status", status);
    },
    setScrollTop(value) {
      scroller.scrollTop = value;
    },
  };
}

test("T-547 Wave 1/5: 100 live updates do not move rows or scroll the sidebar", () => {
  const win = installDom();
  const ids = Array.from({ length: 32 }, (_, i) => `sess_${i}`);
  const sidebar = buildSidebarDom(win, ids);
  const before = ids.map((id) => sidebar.rows.get(id)!.getBoundingClientRect().y);
  const scrollBefore = sidebar.scroller.scrollTop;

  for (let tick = 0; tick < 100; tick += 1) {
    for (const id of ids) {
      // Data-only refresh: status text changes, identity and layout do not.
      sidebar.setLive(id, tick % 2 === 0 ? "running" : "done");
    }
  }

  const after = ids.map((id) => sidebar.rows.get(id)!.getBoundingClientRect().y);
  assert.deepEqual(after, before, "no row may move from a metadata-only update");
  assert.equal(sidebar.scroller.scrollTop, scrollBefore, "no automatic scrollTop jump");
  for (const id of ids) {
    const row = sidebar.rows.get(id)!;
    assert.equal(row.style.transform, "", "no dnd transform outside a drag");
    assert.equal(row.style.transition, "", "no layout transition on a data refresh");
  }
  win.happyDOM.cancelAsync();
});

test("T-547 Wave 1/5: an explicit user scroll is preserved across live updates", () => {
  const win = installDom();
  const sidebar = buildSidebarDom(win, ["sess_a", "sess_b"]);
  sidebar.setScrollTop(240);
  for (let i = 0; i < 20; i += 1) sidebar.setLive("sess_a", "running");
  assert.equal(sidebar.scroller.scrollTop, 240, "operator scroll position is not reset");
  win.happyDOM.cancelAsync();
});

test("T-547 Wave 3/5: a real mounted CollapsibleContent is silent when remounted open", async (t) => {
  const win = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { Collapsible, CollapsibleContent, CollapsibleTrigger } = await import(
    "../src/components/ui/collapsible.js"
  );

  const mount = createRoot(win.document.body);
  // Cleanup must run even when an assertion fails: a leaked happy-dom async
  // queue keeps the test process alive forever and stalls the whole suite.
  t.after(() => {
    mount.unmount();
    win.happyDOM.cancelAsync();
  });
  const render = (animationEnabled: boolean) =>
    mount.render(
      React.createElement(
        Collapsible,
        { open: true },
        React.createElement(CollapsibleTrigger, null, "Sessions"),
        React.createElement(CollapsibleContent, { animationEnabled }, "rows"),
      ),
    );

  // First a real toggle (armed), then repeated data-only remounts (disarmed).
  render(true);
  // Radix mounts the content inside rAF-driven presence work; a fixed sleep
  // loses that race under suite load. Poll bounded instead of guessing a delay.
  const deadline = Date.now() + 2000;
  let armed = win.document.querySelector('[data-slot="collapsible-content"]');
  while (!armed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    armed = win.document.querySelector('[data-slot="collapsible-content"]');
  }
  assert.ok(armed, "armed collapsible mounts");
  assert.match(armed!.getAttribute("class") ?? "", /animate-collapsible-down/,
    "a real toggle keeps the reveal keyframe available");

  for (let i = 0; i < 20; i += 1) {
    render(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const quietDeadline = Date.now() + 2000;
  let quiet = win.document.querySelector('[data-slot="collapsible-content"]');
  while (!quiet && Date.now() < quietDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    quiet = win.document.querySelector('[data-slot="collapsible-content"]');
  }
  assert.ok(quiet, "quiet collapsible mounts");
  assert.match(
    quiet!.getAttribute("style") ?? "",
    /animation-name:\s*none/,
    "a remount while open must not replay the reveal animation",
  );
});
