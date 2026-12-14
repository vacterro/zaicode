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
