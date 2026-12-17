import assert from "node:assert/strict";
import test from "node:test";
import {
  createParkedGoalWatch,
  PARKED_GOAL_FIRST_WAIT_MS,
  PARKED_GOAL_LONGEST_WAIT_MS,
} from "../src/zcode-protocol-v4/parked-goal-watch.js";

const PARKED = { targetID: "g1", status: "paused", pauseOrigin: "system" };
const ACTIVE = { targetID: "g1", status: "active" };

function setup(resume?: () => Promise<boolean>) {
  const state = { stamp: "T-1 ", busy: false, time: 0, folder: "C:/work" as string | undefined };
  const started: string[] = [];
  const watch = createParkedGoalWatch({
    folderOf: () => state.folder,
    readStamp: () => state.stamp,
    isBusy: () => state.busy,
    now: () => state.time,
    resume: async (sessionId, targetId) => {
      started.push(`${sessionId}:${targetId}`);
      const ok = resume ? await resume() : true;
      if (ok) watch.noteTarget(sessionId, ACTIVE);
      return ok;
    },
  });
  return { state, started, watch };
}

test("T-825: a parked goal goes on once SAIPEN changed and stayed so", async () => {
  const { state, started, watch } = setup();
  watch.noteTarget("s", PARKED);
  await watch.look();
  await watch.look();
  assert.deepEqual(started, [], "nothing changed");
  state.stamp = "T-1x";
  await watch.look();
  assert.deepEqual(started, [], "seen once: the board may be half written");
  await watch.look();
  assert.deepEqual(started, ["s:g1"]);
  await watch.look();
  await watch.look();
  assert.equal(started.length, 1, "it runs now");
  watch.stop();
});

test("T-825: SAIPEN answers later; a folder it cannot read is forgotten", async () => {
  const stamps = new Map([
    ["C:/work", "T-1"],
    ["C:/plain", "-"],
  ]);
  const folders: Record<string, string> = { s: "C:/work", plain: "C:/plain" };
  const started: string[] = [];
  const watch = createParkedGoalWatch({
    folderOf: (sessionId) => folders[sessionId],
    readStamp: async (folder) => {
      await new Promise((resolve) => setImmediate(resolve));
      return stamps.get(folder) ?? "-";
    },
    isBusy: () => false,
    now: () => 0,
    resume: async (sessionId, targetId) => {
      started.push(`${sessionId}:${targetId}`);
      watch.noteTarget(sessionId, ACTIVE);
      return true;
    },
  });
  watch.noteTarget("s", PARKED);
  watch.noteTarget("plain", PARKED);
  await watch.look();
  assert.deepEqual(started, [], "the mark taken at the park is the baseline");
  stamps.set("C:/work", "T-1x");
  stamps.set("C:/plain", "T-9");
  await watch.look();
  await watch.look();
  assert.deepEqual(started, ["s:g1"], "only the SAIPEN project goes on");
  watch.stop();
});

test("T-825: the operator's pause, a finished goal and a project without SAIPEN are left alone", async () => {
  const { state, started, watch } = setup();
  watch.noteTarget("operator", { ...PARKED, pauseOrigin: "operator" });
  watch.noteTarget("done", { ...PARKED, status: "complete" });
  state.folder = undefined;
  watch.noteTarget("off", PARKED);
  state.folder = "C:/plain";
  state.stamp = "-";
  watch.noteTarget("plain", PARKED);
  watch.noteTarget("later", PARKED);
  state.stamp = "T-1x";
  for (let i = 0; i < 4; i += 1) await watch.look();
  assert.deepEqual(started, []);
  watch.stop();
});

test("T-825: a goal the operator paused or cleared after the park is forgotten", async () => {
  const { state, started, watch } = setup();
  watch.noteTarget("a", PARKED);
  watch.noteTarget("b", PARKED);
  watch.noteTarget("a", { ...PARKED, pauseOrigin: "operator" });
  watch.noteTarget("b", null);
  state.stamp = "T-1x";
  for (let i = 0; i < 3; i += 1) await watch.look();
  assert.deepEqual(started, []);
  watch.stop();
});

test("T-825: what the session changes itself is no reason to start", async () => {
  const { state, started, watch } = setup();
  watch.noteTarget("s", PARKED);
  state.busy = true;
  state.stamp = "T-1x";
  await watch.look();
  state.busy = false;
  for (let i = 0; i < 3; i += 1) await watch.look();
  assert.deepEqual(started, []);
  watch.stop();
});

test("T-825: a goal that parks again at once waits longer each time, and never loops", async () => {
  const { state, started, watch } = setup();
  watch.noteTarget("s", PARKED);
  const at: number[] = [];
  // Another agent moves the board every minute for a whole day.
  for (let minute = 0; minute < 24 * 60; minute += 1) {
    state.time = minute * 60_000;
    if (minute % 3 === 0) state.stamp = `T-${minute}`;
    const before = started.length;
    await watch.look();
    if (started.length > before) {
      at.push(state.time);
      watch.noteTarget("s", PARKED);
    }
  }
  const gaps = at.slice(1).map((time, index) => time - at[index]!);
  assert.ok(gaps[0]! >= PARKED_GOAL_FIRST_WAIT_MS);
  assert.ok(gaps.slice(5).every((gap) => gap >= PARKED_GOAL_LONGEST_WAIT_MS));
  assert.ok(started.length > 20 && started.length < 32, `${started.length} starts in a day`);
  watch.stop();
});

test("T-825: the operator's own start gives the next park a short wait again", async () => {
  const { state, started, watch } = setup();
  watch.noteTarget("s", PARKED);
  state.stamp = "T-2";
  await watch.look();
  await watch.look();
  watch.noteTarget("s", PARKED);
  // The operator takes it up and it parks once more.
  watch.noteTarget("s", ACTIVE);
  watch.noteTarget("s", PARKED);
  state.stamp = "T-3";
  await watch.look();
  await watch.look();
  assert.equal(started.length, 2, "no wait is left from the earlier automatic start");
  watch.stop();
});

test("T-825: a start that was refused is tried again after the wait", async () => {
  let ok = false;
  const { state, started, watch } = setup(async () => ok);
  watch.noteTarget("s", PARKED);
  state.stamp = "T-1x";
  await watch.look();
  await watch.look();
  assert.equal(started.length, 1);
  await watch.look();
  await watch.look();
  assert.equal(started.length, 1, "not before the wait is over");
  ok = true;
  state.time = PARKED_GOAL_FIRST_WAIT_MS;
  await watch.look();
  assert.equal(started.length, 2);
  watch.stop();
});

test("T-825: no timer runs while nothing is parked", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const set = t.mock.method(globalThis, "setInterval");
  const clear = t.mock.method(globalThis, "clearInterval");
  const { watch } = setup();
  watch.noteTarget("s", ACTIVE);
  assert.equal(set.mock.callCount(), 0);
  watch.noteTarget("s", PARKED);
  watch.noteTarget("other", PARKED);
  assert.equal(set.mock.callCount(), 1);
  watch.noteTarget("s", ACTIVE);
  assert.equal(clear.mock.callCount(), 0);
  watch.noteTarget("other", null);
  assert.equal(clear.mock.callCount(), 1);
  watch.stop();
});
