// SRC-610:R003 (performance audit H1.3): the pixel-snap observer re-measured
// the snapped transcript column on every capture-phase scroll frame and ran its
// mutation callback for every class / style change anywhere in the document.
// happy-dom is a TEST-ONLY devDependency.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";

function installDom() {
  const win = new Window({ url: "http://localhost" });
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
    MutationObserver: win.MutationObserver,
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
  return win;
}

async function frames(win: InstanceType<typeof Window>, count = 3) {
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    await win.happyDOM.waitUntilComplete();
  }
}

test("vertical scrolling and unrelated style churn do not re-measure the column", async () => {
  const win = installDom();
  const doc = win.document;
  const shell = doc.createElement("div");
  const scroller = doc.createElement("div");
  Object.defineProperty(scroller, "scrollLeft", { configurable: true, writable: true, value: 0 });
  Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 });
  const column = doc.createElement("div");
  column.setAttribute("data-v4-timeline-content-column", "true");
  const pinned = doc.createElement("div");
  pinned.setAttribute("data-zaicode-pixel-snap", "xy");
  const unrelated = doc.createElement("button");
  scroller.append(column, pinned);
  shell.append(scroller);
  doc.body.append(shell, unrelated);

  const measured = { column: 0, pinned: 0 };
  const rect = { left: 10.5, top: 3.5, right: 100, bottom: 50, width: 90, height: 47, x: 10.5, y: 3.5 };
  column.getBoundingClientRect = (() => {
    measured.column += 1;
    return rect;
  }) as never;
  pinned.getBoundingClientRect = (() => {
    measured.pinned += 1;
    return rect;
  }) as never;

  const { installZaicodePixelSnap } = await import("../src/zaicode/zaicodePixelSnap.js");
  const uninstall = installZaicodePixelSnap();
  try {
    await frames(win);
    assert.equal(measured.column, 1, "measured once when it mounts");

    // The first scroll of a scroller has no previous scrollLeft: one measure.
    scroller.dispatchEvent(new win.Event("scroll"));
    await frames(win);
    const afterFirstScroll = measured.column;
    const pinnedAfterFirstScroll = measured.pinned;

    for (let step = 1; step <= 20; step += 1) {
      (scroller as unknown as { scrollTop: number }).scrollTop = step * 40;
      scroller.dispatchEvent(new win.Event("scroll"));
      await frames(win, 1);
    }
    assert.equal(measured.column, afterFirstScroll, "20 vertical scroll frames, no column measure");
    assert.ok(measured.pinned >= pinnedAfterFirstScroll + 1, "an xy target still follows vertical scrolling");

    (scroller as unknown as { scrollLeft: number }).scrollLeft = 12;
    scroller.dispatchEvent(new win.Event("scroll"));
    await frames(win);
    assert.equal(measured.column, afterFirstScroll + 1, "a horizontal scroll re-measures the column");

    const beforeChurn = measured.column;
    for (let i = 0; i < 10; i += 1) {
      unrelated.className = `hover-${i}`;
      unrelated.style.opacity = String(i / 10);
    }
    // Streaming: nodes appended deep inside the column.
    for (let i = 0; i < 10; i += 1) column.append(doc.createElement("p"));
    await frames(win);
    assert.equal(measured.column, beforeChurn, "unrelated class/style churn and streaming inside the column measure nothing");

    shell.className = "sidebar-open";
    await frames(win);
    assert.equal(measured.column, beforeChurn + 1, "a class change on an ancestor still re-measures");
  } finally {
    uninstall();
    await win.happyDOM.close();
  }
});
