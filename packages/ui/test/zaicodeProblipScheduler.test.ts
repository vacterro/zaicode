import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeProblipSettings } from "../src/zaicode/zaicodeAudio.js";
import { createZaicodeProblipScheduler } from "../src/zaicode/zaicodeProblipScheduler.js";

// T-849 / SRC-649: "Проблип у меня каждые пол секунды триггерится ... и стакается".
// Every cue writes the day counter, and that write sends the settings change event
// the scheduler listens to. The event arrived while the cue played, when no timer
// was pending, and started a second chain 500 ms later; the first chain re-armed
// as well. One more chain per blip.

function settings(over: Partial<ZaicodeProblipSettings> = {}): ZaicodeProblipSettings {
  return {
    running: true,
    runOnLaunch: false,
    interval: "FIXED_5S",
    manualFrom: 4,
    manualTo: 7,
    sounds: ["sound_original"],
    volume: 5,
    skipWhileBusy: true,
    showCounter: true,
    ...over,
  };
}

async function advance(t: test.TestContext, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) {
    t.mock.timers.tick(100);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  }
}

function harness(current: { value: ZaicodeProblipSettings }, cueMs = 0) {
  const plays: number[] = [];
  let now = 0;
  const scheduler = createZaicodeProblipScheduler({
    read: () => current.value,
    playCue: () => {
      plays.push(now);
      // A storm grows without bound; stop it so a broken scheduler fails instead of hanging.
      if (plays.length > 300) current.value = { ...current.value, running: false };
      // The day counter write: the change event reaches the scheduler mid-cue.
      scheduler.sync();
      return cueMs === 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, cueMs));
    },
    setTimer: (callback, ms) => setTimeout(callback, ms) as unknown as number,
    clearTimer: (timer) => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>),
  });
  return {
    scheduler,
    plays,
    tickClock: (ms: number) => {
      now += ms;
    },
  };
}

test("a cue that writes the counter does not start a second chain", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const run = harness(current);
  run.scheduler.sync();
  await advance(t, 60_000);
  // First cue after 500 ms, then one every 5 s: 12 within a minute, never a storm.
  assert.ok(run.plays.length >= 11 && run.plays.length <= 13, `plays in 60 s: ${run.plays.length}`);
});

test("a cue still playing when the counter changes keeps one chain", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const run = harness(current, 800);
  run.scheduler.sync();
  await advance(t, 60_000);
  assert.ok(run.plays.length >= 10 && run.plays.length <= 12, `plays in 60 s: ${run.plays.length}`);
});

test("stop silences a chain whose cue is still playing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const run = harness(current, 800);
  run.scheduler.sync();
  await advance(t, 600); // the first cue is playing now
  current.value = settings({ running: false });
  run.scheduler.sync();
  const before = run.plays.length;
  await advance(t, 30_000);
  assert.equal(run.plays.length, before, "no cue after stop");
});

test("a new interval replaces the chain instead of adding one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const run = harness(current, 800);
  run.scheduler.sync();
  await advance(t, 600); // mid-cue
  current.value = settings({ interval: "FIXED_10S" });
  run.scheduler.sync();
  const before = run.plays.length;
  await advance(t, 60_000);
  const after = run.plays.length - before;
  assert.ok(after >= 5 && after <= 7, `plays in 60 s at 10 s: ${after}`);
});

// T-856: every main window loads its own copy of the audio module. Without an
// app-wide owner, two windows with Problip on meant two chains over each other.
function fakeLocks() {
  let holder: Promise<unknown> | null = null;
  const waiting: (() => void)[] = [];
  return {
    request(_name: string, callback: () => Promise<unknown>): Promise<unknown> {
      return new Promise((resolve, reject) => {
        const run = () => {
          holder = Promise.resolve()
            .then(callback)
            .then(resolve, reject)
            .finally(() => {
              holder = null;
              waiting.shift()?.();
            });
        };
        if (holder === null) run();
        else waiting.push(run);
      });
    },
  };
}

function windowHarness(
  current: { value: ZaicodeProblipSettings },
  locks: ReturnType<typeof fakeLocks>,
  plays: string[],
  name: string,
  claim: (locks: never) => { ready: Promise<boolean>; release: () => void },
) {
  const scheduler = createZaicodeProblipScheduler({
    read: () => current.value,
    playCue: () => {
      plays.push(name);
      scheduler.sync();
      return Promise.resolve();
    },
    setTimer: (callback, ms) => setTimeout(callback, ms) as unknown as number,
    clearTimer: (timer) => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>),
    claimLead: () => claim(locks as never),
  });
  return scheduler;
}

test("T-856: two windows with Problip on blip as one chain, not two", async (t) => {
  const { claimProblipLead } = await import("../src/zaicode/zaicodeProblipScheduler.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const locks = fakeLocks();
  const plays: string[] = [];
  const a = { value: settings({ interval: "FIXED_5S" }) };
  const b = { value: settings({ interval: "FIXED_5S" }) };
  windowHarness(a, locks, plays, "A", claimProblipLead).sync();
  windowHarness(b, locks, plays, "B", claimProblipLead).sync();
  await advance(t, 60_000);
  assert.ok(plays.length >= 11 && plays.length <= 13, `plays in 60 s: ${plays.length}`);
  assert.deepEqual([...new Set(plays)], ["A"], "only the owner window plays");
});

test("T-856: when the owner window lets go (closed, or its chain ended), the next window takes the chain over", async (t) => {
  const { claimProblipLead } = await import("../src/zaicode/zaicodeProblipScheduler.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const locks = fakeLocks();
  const plays: string[] = [];
  const a = { value: settings({ interval: "FIXED_5S" }) };
  const b = { value: settings({ interval: "FIXED_5S" }) };
  const winA = windowHarness(a, locks, plays, "A", claimProblipLead);
  const winB = windowHarness(b, locks, plays, "B", claimProblipLead);
  winA.sync();
  winB.sync();
  await advance(t, 20_000);
  a.value = settings({ running: false });
  winA.sync();
  const before = plays.length;
  await advance(t, 30_000);
  const after = plays.slice(before);
  assert.ok(after.length >= 5 && after.length <= 7, `plays after hand-over: ${after.length}`);
  assert.deepEqual([...new Set(after)], ["B"]);
});

test("T-856: a window stopped while it waits never plays later", async (t) => {
  const { claimProblipLead } = await import("../src/zaicode/zaicodeProblipScheduler.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const locks = fakeLocks();
  const plays: string[] = [];
  const a = { value: settings({ interval: "FIXED_5S" }) };
  const b = { value: settings({ interval: "FIXED_5S" }) };
  const winA = windowHarness(a, locks, plays, "A", claimProblipLead);
  const winB = windowHarness(b, locks, plays, "B", claimProblipLead);
  winA.sync();
  winB.sync();
  await advance(t, 6_000);
  b.value = settings({ running: false });
  winB.sync();
  a.value = settings({ running: false });
  winA.sync();
  const before = plays.length;
  await advance(t, 30_000);
  assert.equal(plays.length, before, "no window plays after both stopped");
});

test("T-856: without the Locks API a window keeps its own chain", async () => {
  const { claimProblipLead } = await import("../src/zaicode/zaicodeProblipScheduler.js");
  const claim = claimProblipLead(undefined);
  assert.equal(await claim.ready, true);
});

test("T-856: a stop that lands between arming and firing plays nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const run = harness(current);
  run.scheduler.sync();
  // The stop is in the switch, but no sync reached the scheduler yet (a hand-over).
  current.value = settings({ running: false });
  await advance(t, 30_000);
  assert.equal(run.plays.length, 0);
});

test("T-856: a counter write from another window never carries the switch", async () => {
  const { adoptProblipStorageEvent, PROBLIP_SWITCH_KEY, problipSwitchValue } = await import(
    "../src/zaicode/zaicodeProblipScheduler.js"
  );
  type S = { problip: { running: boolean; volume: number }; problipDays: Record<string, number> };
  const normalize = (raw: unknown) => raw as S;
  const stopped: S = { problip: { running: false, volume: 5 }, problipDays: { d: 1 } };
  // Window A had not seen the stop yet and wrote its counter with running:true.
  const fromCounter = adoptProblipStorageEvent(
    stopped,
    { key: "zaicode-audio-v1", newValue: JSON.stringify({ problip: { running: true, volume: 7 }, problipDays: { d: 2 } }) },
    "zaicode-audio-v1",
    normalize,
  );
  assert.equal(fromCounter?.problip.running, false, "the stop stays");
  assert.equal(fromCounter?.problip.volume, 7, "the other settings are adopted");
  assert.deepEqual(fromCounter?.problipDays, { d: 2 }, "the counter is adopted");
  // The operator's toggle in another window does carry it.
  const fromSwitch = adoptProblipStorageEvent(
    stopped,
    { key: PROBLIP_SWITCH_KEY, newValue: problipSwitchValue(true, 1) },
    "zaicode-audio-v1",
    normalize,
  );
  assert.equal(fromSwitch?.problip.running, true);
  // Unrelated keys, removals and garbage change nothing.
  assert.equal(adoptProblipStorageEvent(stopped, { key: "other", newValue: "{}" }, "zaicode-audio-v1", normalize), undefined);
  assert.equal(adoptProblipStorageEvent(stopped, { key: PROBLIP_SWITCH_KEY, newValue: null }, "zaicode-audio-v1", normalize), undefined);
  assert.equal(adoptProblipStorageEvent(stopped, { key: PROBLIP_SWITCH_KEY, newValue: "{" }, "zaicode-audio-v1", normalize), undefined);
  assert.notEqual(problipSwitchValue(true, 1), problipSwitchValue(true, 2), "every toggle is a change");
});

test("T-860: run on launch decides once per app launch, not once per window", async () => {
  const { problipRunningAtWindowStart, problipSwitchValue } = await import(
    "../src/zaicode/zaicodeProblipScheduler.js"
  );
  // First window of a new launch: the launch setting, and it claims the launch.
  assert.deepEqual(
    problipRunningAtWindowStart({ runOnLaunch: true, launchKey: "L2", storedLaunchKey: "L1", storedSwitch: problipSwitchValue(false, 1) }),
    { running: true, claimLaunch: true },
  );
  // A window opened later in the same launch after the operator stopped: stays silent.
  assert.deepEqual(
    problipRunningAtWindowStart({ runOnLaunch: true, launchKey: "L2", storedLaunchKey: "L2", storedSwitch: problipSwitchValue(false, 2) }),
    { running: false, claimLaunch: false },
  );
  // ...and after the operator turned it on with run-on-launch off: joins in.
  assert.deepEqual(
    problipRunningAtWindowStart({ runOnLaunch: false, launchKey: "L2", storedLaunchKey: "L2", storedSwitch: problipSwitchValue(true, 3) }),
    { running: true, claimLaunch: false },
  );
  // No launch identity (tests, a browser build): the earlier per-window rule.
  assert.deepEqual(
    problipRunningAtWindowStart({ runOnLaunch: true, launchKey: null, storedLaunchKey: "L2", storedSwitch: problipSwitchValue(false, 4) }),
    { running: true, claimLaunch: false },
  );
  // An unreadable switch in the same launch falls back to the launch setting.
  assert.deepEqual(
    problipRunningAtWindowStart({ runOnLaunch: false, launchKey: "L2", storedLaunchKey: "L2", storedSwitch: "{" }),
    { running: false, claimLaunch: false },
  );
});

// T-866: a chain that starts again (a reload, a schedule change, a hand-over) played its first cue
// 500 ms after the start, however recently the last cue played. Packaged acceptance saw it as two
// cues 2.2 s apart across a renderer reload. A restart now keeps the gap since the last cue.
function clockedHarness(current: { value: ZaicodeProblipSettings }, lastCueAt: { value: number | null }) {
  const plays: number[] = [];
  const scheduler = createZaicodeProblipScheduler({
    read: () => current.value,
    playCue: () => {
      plays.push(Date.now());
      return Promise.resolve();
    },
    setTimer: (callback, ms) => setTimeout(callback, ms) as unknown as number,
    clearTimer: (timer) => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>),
    lastCueAt: () => lastCueAt.value,
    recordCue: (at) => {
      lastCueAt.value = at;
    },
  });
  return { scheduler, plays };
}

test("T-866: a renderer that starts the chain again keeps the gap since the last cue", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const lastCueAt = { value: 100_000 - 1_000 } as { value: number | null };
  const { scheduler, plays } = clockedHarness(current, lastCueAt);
  scheduler.sync();
  await advance(t, 3_900);
  assert.deepEqual(plays, [], "no cue 500 ms after the restart when the last one played 1 s ago");
  await advance(t, 200);
  assert.deepEqual(plays, [104_000], "the first cue keeps the 5 s gap since the last cue");
  current.value = { ...current.value, running: false };
  scheduler.sync();
});

test("T-866: a start long after the last cue still answers within 500 ms", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const lastCueAt = { value: 10_000 } as { value: number | null };
  const { scheduler, plays } = clockedHarness(current, lastCueAt);
  scheduler.sync();
  await advance(t, 600);
  assert.deepEqual(plays, [100_500]);
  current.value = { ...current.value, running: false };
  scheduler.sync();
});

test("T-866: a schedule change right after a cue does not play the next one 500 ms later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const lastCueAt = { value: null } as { value: number | null };
  const { scheduler, plays } = clockedHarness(current, lastCueAt);
  scheduler.sync();
  await advance(t, 600);
  assert.deepEqual(plays, [100_500]);
  current.value = { ...current.value, interval: "FIXED_10S" };
  scheduler.sync();
  await advance(t, 9_000);
  assert.deepEqual(plays, [100_500], "the new schedule waits its own gap after the last cue");
  await advance(t, 1_100);
  assert.deepEqual(plays, [100_500, 110_500]);
  current.value = { ...current.value, running: false };
  scheduler.sync();
});

test("T-866: a recorded cue time in the future (the clock went back) is ignored", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const current = { value: settings({ interval: "FIXED_5S" }) };
  const lastCueAt = { value: 900_000 } as { value: number | null };
  const { scheduler, plays } = clockedHarness(current, lastCueAt);
  scheduler.sync();
  await advance(t, 600);
  assert.deepEqual(plays, [100_500]);
  current.value = { ...current.value, running: false };
  scheduler.sync();
});
