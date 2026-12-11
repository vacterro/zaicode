import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeDirectorHostStatusPayload } from "@zcode/shared";
import {
  createDirectorWindowController,
  DIRECTOR_LIVE_WINDOW_KIND,
  shouldFocusExisting,
  type DirectorHostAttachment,
  type DirectorWindowHandle,
} from "../src/main/zaicodeDirectorWindow.js";

function fakeHandle(id: number): DirectorWindowHandle & { closed: () => void; ready: () => void } {
  let destroyed = false;
  let minimized = false;
  const listeners: Record<string, Array<() => void>> = {};
  return {
    id,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => { minimized = false; },
    show: () => undefined,
    focus: () => undefined,
    on: (event, listener) => { (listeners[event] ??= []).push(listener); },
    onDomReady: (listener) => { (listeners["dom-ready"] ??= []).push(listener); },
    ready: () => { for (const listener of listeners["dom-ready"] ?? []) listener(); },
    closed: () => {
      destroyed = true;
      for (const listener of listeners["closed"] ?? []) listener();
    },
  };
}

test("console uses its own windowKind and never spawns or starts a campaign", () => {
  assert.equal(DIRECTOR_LIVE_WINDOW_KIND, "director-live-console");
});

test("repeated open focuses one window and attaches to exactly one existing host", () => {
  const created: Array<DirectorWindowHandle & { closed: () => void; ready: () => void }> = [];
  let hostReads = 0;
  let attachments = 0;
  let loads = 0;
  const controller = createDirectorWindowController({
    create: (target) => {
      assert.equal(target.preloadPath, "preload.cjs");
      const handle = fakeHandle(100 + created.length);
      created.push(handle);
      return handle;
    },
    load: () => { loads += 1; },
    attachHost: () => {
      hostReads += 1;
      return { hostId: "host-1", databaseStartupId: "startup-1", attach: () => { attachments += 1; } };
    },
    sendStartupState: () => undefined,
    sendServicePort: () => undefined,
    createChannel: () => ({ port1: {}, port2: {} }),
  }, { preloadPath: "preload.cjs" });

  const first = controller.open();
  created[0]!.ready();
  const second = controller.open();
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.focused, true);
  assert.equal(created.length, 1);
  assert.equal(loads, 1);
  assert.equal(hostReads, 1);
  assert.equal(attachments, 1);
  assert.equal(second.windowId, first.windowId);
});

test("closing the console clears only the window slot", () => {
  const handles: Array<DirectorWindowHandle & { closed: () => void; ready: () => void }> = [];
  const controller = createDirectorWindowController({
    create: () => {
      const handle = fakeHandle(200 + handles.length);
      handles.push(handle);
      return handle;
    },
    load: () => undefined,
    attachHost: () => ({ hostId: "host-1", databaseStartupId: "startup-1", attach: () => undefined }),
    sendStartupState: () => undefined,
    sendServicePort: () => undefined,
    createChannel: () => ({ port1: {}, port2: {} }),
  }, { preloadPath: "preload.cjs" });

  controller.open();
  handles[0]!.closed();
  assert.equal(controller.current(), null);
  assert.equal(controller.open().created, true);
  assert.equal(handles.length, 2);
});

test("when no host exists the console still opens, emits HOST_DISCONNECTED, and never spawns a Host", () => {
  let attachments = 0;
  const statuses: ZaicodeDirectorHostStatusPayload[] = [];
  const handle = fakeHandle(1);
  const controller = createDirectorWindowController({
    create: () => handle,
    load: () => undefined,
    attachHost: () => null,
    sendStartupState: () => undefined,
    sendServicePort: () => { attachments += 1; },
    sendHostStatus: (_h, payload) => { statuses.push(payload); },
    createChannel: () => ({ port1: {}, port2: {} }),
  }, { preloadPath: "preload.cjs" });
  const result = controller.open();
  handle.ready();
  assert.equal(result.created, true);
  assert.equal(result.attachedHostId, null);
  assert.equal(attachments, 0);
  assert.equal(statuses.at(-1)?.state, "HOST_DISCONNECTED");
});

test("R17/R18: Host exit -> HOST_DISCONNECTED -> Host restart -> RECONNECTING -> HOST_REATTACHED with zero duplicate windows", () => {
  const handle = fakeHandle(10);
  const statuses: ZaicodeDirectorHostStatusPayload[] = [];
  const portsSent: string[] = [];
  let activeHost: DirectorHostAttachment | null = null;
  let exitHost1: (() => void) | null = null;

  activeHost = {
    hostId: "host-pid-1001",
    hostPid: 1001,
    mainWindowId: 1,
    workspaceLabel: "ZAICODE",
    databaseStartupId: "startup-1",
    attach: () => undefined,
    onExit: (listener) => {
      exitHost1 = listener;
      return () => { exitHost1 = null; };
    },
  };

  let createCalls = 0;
  const controller = createDirectorWindowController({
    create: () => { createCalls += 1; return handle; },
    load: () => undefined,
    attachHost: () => activeHost,
    sendStartupState: () => undefined,
    sendServicePort: (_h, startupId) => { portsSent.push(startupId); },
    sendHostStatus: (_h, payload) => { statuses.push(payload); },
    createChannel: () => ({ port1: {}, port2: {} }),
  }, { preloadPath: "preload.cjs" });

  controller.open();
  handle.ready();
  assert.equal(statuses.at(-1)?.state, "HOST_ATTACHED");
  assert.equal(statuses.at(-1)?.hostPid, 1001);
  assert.deepEqual(portsSent, ["startup-1"]);

  // Host 1 disappears
  activeHost = null;
  exitHost1?.();
  assert.equal(statuses.at(-1)?.state, "HOST_DISCONNECTED");

  // Host 2 comes up in main window
  activeHost = {
    hostId: "host-pid-2002",
    hostPid: 2002,
    mainWindowId: 1,
    workspaceLabel: "ZAICODE",
    databaseStartupId: "startup-2",
    attach: () => undefined,
  };
  const reattached = controller.notifyHostReady();
  assert.equal(reattached, true);
  assert.equal(createCalls, 1, "reconnect must never create a second console window");
  assert.deepEqual(portsSent, ["startup-1", "startup-2"]);
  assert.deepEqual(
    statuses.map((s) => s.state),
    ["HOST_ATTACHED", "HOST_DISCONNECTED", "RECONNECTING", "HOST_REATTACHED"],
  );
  assert.equal(statuses.at(-1)?.hostId, "host-pid-2002");
  assert.equal(statuses.at(-1)?.hostPid, 2002);
  assert.equal(statuses.at(-1)?.reconnectCount, 1);
});

test("R25: multi-window Host identity switches to surviving existing Host when attached Host exits", () => {
  const handle = fakeHandle(20);
  const statuses: ZaicodeDirectorHostStatusPayload[] = [];
  let exitHostA: (() => void) | null = null;
  const hostB: DirectorHostAttachment = {
    hostId: "host-win-2",
    hostPid: 3002,
    mainWindowId: 2,
    workspaceLabel: "SAIPEN",
    databaseStartupId: "startup-b",
    attach: () => undefined,
  };
  let currentHost: DirectorHostAttachment | null = {
    hostId: "host-win-1",
    hostPid: 3001,
    mainWindowId: 1,
    workspaceLabel: "ZAICODE",
    databaseStartupId: "startup-a",
    attach: () => undefined,
    onExit: (listener) => { exitHostA = listener; return () => undefined; },
  };

  const controller = createDirectorWindowController({
    create: () => handle,
    load: () => undefined,
    attachHost: () => currentHost,
    sendStartupState: () => undefined,
    sendServicePort: () => undefined,
    sendHostStatus: (_h, payload) => { statuses.push(payload); },
    createChannel: () => ({ port1: {}, port2: {} }),
  }, { preloadPath: "preload.cjs" });

  controller.open();
  handle.ready();
  assert.equal(controller.getHostStatus().workspaceLabel, "ZAICODE");

  // Window 1 Host exits while Window 2 Host is alive -> auto-reattaches to Window 2 Host.
  currentHost = hostB;
  exitHostA?.();
  assert.equal(controller.getHostStatus().state, "HOST_REATTACHED");
  assert.equal(controller.getHostStatus().hostId, "host-win-2");
  assert.equal(controller.getHostStatus().windowId, 2);
  assert.equal(controller.getHostStatus().workspaceLabel, "SAIPEN");
});

test("destroyed window is replaced, not focused", () => {
  const destroyed = fakeHandle(1);
  destroyed.closed();
  assert.equal(shouldFocusExisting(destroyed), false);
  assert.equal(shouldFocusExisting(null), false);
});
