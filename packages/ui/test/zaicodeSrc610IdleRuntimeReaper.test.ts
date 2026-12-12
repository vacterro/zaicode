import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ZAICODE_IDLE_RUNTIME_CHECK_MS,
  ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS,
  pickZaicodeIdleRuntimeReleases,
  startZaicodeIdleRuntimeReaper,
  zaicodeBriefsKeepRuntime,
  zaicodeRuntimeKey,
  type ZaicodeRuntimeTarget,
} from "../src/zaicode/zaicodeIdleRuntimeReaper.js";
import { useZaicodeSessionBriefs, type ZaicodeSessionBrief } from "../src/zaicode/zaicodeContinue.js";
import { setZaicodeLiveRun, useZaicodeLiveRuns } from "../src/zaicode/zaicodeLiveRuns.js";

// SRC-610:R011 (audit H5): an idle primary-lane app-server is released after a keep-warm window.

const IDLE: ZaicodeRuntimeTarget = { workspacePath: "C:\\proj\\idle" };

function brief(over: Partial<ZaicodeSessionBrief>): ZaicodeSessionBrief {
  return {
    sessionId: "s1",
    title: "s1",
    projectKey: "C:\\proj\\idle",
    workspacePath: "C:\\proj\\idle",
    running: false,
    waiting: false,
    failed: false,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 0,
    model: null,
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    ...over,
  };
}

function harness(active: string | null = null) {
  let clock = 1_000_000;
  let tick: (() => void) | null = null;
  const listeners: Array<(event: { workspacePath: string; workspaceIdentity?: string; state: "available" | "unavailable" }) => void> = [];
  const released: string[] = [];
  const agentService = {
    onAgentRuntimeLifecycle(listener: (typeof listeners)[number]) {
      listeners.push(listener);
      return { dispose: () => listeners.splice(listeners.indexOf(listener), 1) };
    },
  };
  const taskService = {
    async releaseWorkspacePreparation(params: { workspacePath: string }) {
      released.push(params.workspacePath);
      // The Host reports the runtime gone after a release.
      for (const listener of [...listeners]) listener({ workspacePath: params.workspacePath, state: "unavailable" });
    },
  };
  const stop = startZaicodeIdleRuntimeReaper({
    agentService: agentService as never,
    taskService: taskService as never,
    activeWorkspacePath: () => active,
    now: () => clock,
    every: (run, ms) => {
      assert.equal(ms, ZAICODE_IDLE_RUNTIME_CHECK_MS);
      tick = run;
      return () => { tick = null; };
    },
  });
  return {
    released,
    listeners,
    emit(workspacePath: string, state: "available" | "unavailable") {
      for (const listener of [...listeners]) listener({ workspacePath, state });
    },
    async advance(ms: number) {
      for (let spent = 0; spent < ms; spent += ZAICODE_IDLE_RUNTIME_CHECK_MS) {
        clock += ZAICODE_IDLE_RUNTIME_CHECK_MS;
        tick?.();
        await Promise.resolve();
      }
    },
    stop,
  };
}

function resetStores() {
  useZaicodeSessionBriefs.setState({ sessions: [], signature: "" });
  useZaicodeLiveRuns.setState({ runs: {} });
}

test("SRC-610:R011 an idle runtime is released once, only after the whole keep-warm window", async () => {
  resetStores();
  const h = harness();
  h.emit(IDLE.workspacePath, "available");
  await h.advance(ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS);
  assert.deepEqual(h.released, [], "not before the window has fully passed");
  await h.advance(2 * ZAICODE_IDLE_RUNTIME_CHECK_MS);
  assert.deepEqual(h.released, [IDLE.workspacePath]);
  await h.advance(3 * ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS);
  assert.deepEqual(h.released, [IDLE.workspacePath], "a released runtime is not released again");
  h.stop();
  assert.equal(h.listeners.length, 0, "dispose unsubscribes the lifecycle");
});

test("SRC-610:R011 a running, waiting or draining session keeps its runtime", async () => {
  for (const pinned of [
    brief({ running: true }),
    brief({ waiting: true }),
    brief({ queue: { autoDrain: true, itemCount: 2 } }),
  ]) {
    resetStores();
    useZaicodeSessionBriefs.setState({ sessions: [pinned] });
    const h = harness();
    h.emit(IDLE.workspacePath, "available");
    await h.advance(3 * ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS);
    assert.deepEqual(h.released, [], JSON.stringify(pinned));
    h.stop();
  }
});

test("SRC-610:R011 an open chat reporting a run, or the active workspace, keeps the runtime", async () => {
  resetStores();
  setZaicodeLiveRun("s9", IDLE.workspacePath, true);
  let h = harness();
  h.emit(IDLE.workspacePath, "available");
  await h.advance(3 * ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS);
  assert.deepEqual(h.released, [], "live run");
  h.stop();

  resetStores();
  h = harness("c:/PROJ/idle/");
  h.emit(IDLE.workspacePath, "available");
  await h.advance(3 * ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS);
  assert.deepEqual(h.released, [], "active workspace, compared without case or slash style");
  h.stop();
});

test("SRC-610:R011 work in the window restarts the keep-warm count", async () => {
  resetStores();
  const h = harness();
  h.emit(IDLE.workspacePath, "available");
  await h.advance(ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS - ZAICODE_IDLE_RUNTIME_CHECK_MS);
  useZaicodeSessionBriefs.setState({ sessions: [brief({ running: true })] });
  await h.advance(ZAICODE_IDLE_RUNTIME_CHECK_MS);
  useZaicodeSessionBriefs.setState({ sessions: [brief({ running: false })] });
  await h.advance(ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS - ZAICODE_IDLE_RUNTIME_CHECK_MS);
  assert.deepEqual(h.released, [], "the window counts from the end of the work");
  await h.advance(3 * ZAICODE_IDLE_RUNTIME_CHECK_MS);
  assert.deepEqual(h.released, [IDLE.workspacePath]);
  h.stop();
});

test("SRC-610:R011 a paused queue does not pin the runtime; an unavailable runtime is forgotten", () => {
  assert.equal(
    zaicodeBriefsKeepRuntime([brief({ queue: { autoDrain: true, itemCount: 3, pauseReasonCode: "provider_error" } })], IDLE),
    false,
  );
  assert.equal(zaicodeBriefsKeepRuntime([brief({ running: true, workspacePath: "C:\\other" })], IDLE), false);
  const idleSince = new Map([[zaicodeRuntimeKey(IDLE), 0]]);
  const due = pickZaicodeIdleRuntimeReleases({
    now: 10 * ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS,
    keepWarmMs: ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS,
    runtimes: new Map(),
    idleSince,
    releasing: new Set(),
    keepAlive: () => false,
  });
  assert.deepEqual(due, []);
  assert.equal(idleSince.size, 0);
});

test("SRC-610:R011 the app runtime mounts the expiry and a held connection keeps a runtime", () => {
  const runtime = readFileSync(new URL("../src/zaicode/ZaicodeAppRuntime.tsx", import.meta.url), "utf8");
  assert.match(runtime, /useZaicodeIdleRuntimeExpiry\(\);/);
  const reaper = readFileSync(new URL("../src/zaicode/zaicodeIdleRuntimeReaper.ts", import.meta.url), "utf8");
  assert.match(reaper, /isLocalWorkspaceConnectionOpen\(target\.workspacePath, target\.workspaceIdentity\)/);
  assert.match(reaper, /workspaceRuntimeHasLiveWork\(workspaceState\)/);
});
