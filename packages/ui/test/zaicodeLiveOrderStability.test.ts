import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";
import { ZaicodeRunClock } from "../src/zaicode/zaicodeRunClock.js";
import {
  ZAICODE_SIDEBAR_DEFAULT_PREFS,
  advanceZaicodeLiveEpisodes,
  isZaicodeProjectLiveNow,
  orderZaicodeProjectSections,
  projectLiveOf,
  type ZaicodeProjectLive,
} from "../src/zaicode/zaicodeSidebarPrefs.js";

// Operator report 2026-12-18: with LIVE (OTSE) on, projects changed position
// every half second. They should only move up when they start working, and
// two working projects must not swap places on every activity tick.
//
// The old ranking used lastActivityAt, which advances with every streamed
// event. LIVE episodes pin a start per project instead: a new project enters
// with a newer start and rises; a project that stays LIVE (including the grace
// hold after it finishes) keeps its place.

const NOW = 1_700_000_000_000;
const TICK = 500;

const PREFS = {
  ...ZAICODE_SIDEBAR_DEFAULT_PREFS,
  slots: false,
  liveFirst: true,
  liveOrder: "recent" as const,
  liveHoldMs: 120_000,
  liveIncludeWaiting: true,
  liveRemainInPosition: false,
};

const live = (over: Partial<ZaicodeProjectLive>): ZaicodeProjectLive => ({
  running: 0,
  waiting: 0,
  ratio: 0.5,
  lastActivityAt: 0,
  since: 0,
  ...over,
});

/** One sidebar pass: track LIVE episodes, attach them, and order the list. */
function sidebarPass(
  keys: readonly string[],
  liveOf: (key: string) => ZaicodeProjectLive | undefined,
  episodes: Map<string, number>,
  now: number,
): { order: string[]; episodes: Map<string, number> } {
  const nextEpisodes = advanceZaicodeLiveEpisodes(
    episodes,
    keys,
    (key) => isZaicodeProjectLiveNow(liveOf(key), PREFS, now),
    (key) => {
      const state = liveOf(key);
      return state && state.since > 0 ? state.since : (state?.lastActivityAt ?? 0);
    },
    now,
  );
  const order = orderZaicodeProjectSections(keys, {
    prefs: PREFS,
    now,
    liveOf: (key) => {
      const state = liveOf(key);
      if (!state) return undefined;
      const liveSince = nextEpisodes.get(key);
      return liveSince === undefined ? state : { ...state, liveSince };
    },
  }).flatMap((section) => section.keys);
  return { order, episodes: nextEpisodes };
}

test("LIVE recency: the pure ranking falls back to the streak start, not last activity", () => {
  const order = orderZaicodeProjectSections(["old", "new", "mid"], {
    prefs: PREFS,
    now: NOW,
    liveOf: (key) =>
      live({
        running: 1,
        // lastActivityAt is deliberately inverted: the oldest run just emitted.
        lastActivityAt:
          key === "old" ? NOW : key === "mid" ? NOW - 60_000 : NOW - 3_600_000,
        since: key === "old" ? NOW - 3_600_000 : key === "mid" ? NOW - 60_000 : NOW,
      }),
  }).at(0)!.keys;
  assert.deepEqual(order, ["new", "mid", "old"], "the run start decides, not the last event");
});

test("50 activity ticks do not reshuffle running LIVE projects", () => {
  const keys = ["a", "b", "c", "d"];
  const since: Record<string, number> = {
    a: NOW - 4_000,
    b: NOW - 3_000,
    c: NOW - 2_000,
    d: NOW - 1_000,
  };
  let episodes = new Map<string, number>();
  for (let tick = 0; tick < 50; tick += 1) {
    const now = NOW + tick * TICK;
    // Every tick the currently lowest-ranked project emits the newest event.
    const hot = keys[tick % keys.length]!;
    const liveOf = (key: string): ZaicodeProjectLive =>
      live({
        running: 1,
        since: since[key],
        lastActivityAt: key === hot ? now : now - 5_000,
        ratio: ((tick + keys.indexOf(key)) % 10) / 10,
      });
    const pass = sidebarPass(keys, liveOf, episodes, now);
    episodes = pass.episodes;
    assert.deepEqual(
      pass.order,
      ["d", "c", "b", "a"],
      `tick ${tick}: LIVE order must not follow the last activity event`,
    );
  }
});

test("a project that starts working rises and keeps its place while it works", () => {
  let episodes = new Map<string, number>();
  const state = new Map<string, ZaicodeProjectLive>([
    ["a", live({ running: 1, since: NOW - 10_000, lastActivityAt: NOW - 10_000 })],
    ["b", live({ lastActivityAt: NOW - 3_600_000 })],
    ["c", live({ lastActivityAt: NOW - 3_600_000 })],
  ]);
  const liveOf = (key: string) => state.get(key);
  const pass = (now: number) => {
    const result = sidebarPass(["a", "b", "c"], liveOf, episodes, now);
    episodes = result.episodes;
    return result.order;
  };

  assert.deepEqual(pass(NOW), ["a", "b", "c"]);
  // b starts working later: it rises above a.
  state.set("b", live({ running: 1, since: NOW + 5_000, lastActivityAt: NOW + 5_000 }));
  assert.deepEqual(pass(NOW + 5_000), ["b", "a", "c"]);
  // Activity ticks for both keep them in place.
  for (let tick = 1; tick <= 20; tick += 1) {
    const now = NOW + 5_000 + tick * TICK;
    const a = state.get("a")!;
    const b = state.get("b")!;
    state.set("a", { ...a, lastActivityAt: tick % 2 === 0 ? now : now - 400 });
    state.set("b", { ...b, lastActivityAt: tick % 2 === 0 ? now - 400 : now });
    assert.deepEqual(pass(now), ["b", "a", "c"], `tick ${tick}: running projects swapped`);
  }
  // c starts working later still: up only, no one else moves.
  state.set("c", live({ running: 1, since: NOW + 30_000, lastActivityAt: NOW + 30_000 }));
  assert.deepEqual(pass(NOW + 30_000), ["c", "b", "a"]);
});

test("a finished project keeps its place through the hold instead of jumping to the top", () => {
  let episodes = new Map<string, number>();
  const state = new Map<string, ZaicodeProjectLive>([
    ["c", live({ lastActivityAt: NOW - 3_600_000 })],
    ["a", live({ running: 1, since: NOW - 2_000, lastActivityAt: NOW - 2_000 })],
    ["b", live({ running: 1, since: NOW - 1_000, lastActivityAt: NOW - 1_000 })],
  ]);
  const liveOf = (key: string) => state.get(key);
  const pass = (now: number) => {
    const result = sidebarPass(["c", "a", "b"], liveOf, episodes, now);
    episodes = result.episodes;
    return result.order;
  };
  assert.deepEqual(pass(NOW), ["b", "a", "c"]);

  // a finishes; its last activity is now the newest of all, but it must keep
  // its place (below b) through the grace hold.
  const finish = NOW + 1_000;
  state.set("a", live({ running: 0, since: 0, lastActivityAt: finish }));
  state.set("b", { ...state.get("b")!, lastActivityAt: finish + 400 });
  assert.deepEqual(pass(finish + 500), ["b", "a", "c"]);

  // Raw fallback ranking without the episode start would put the finished
  // project on top -- the regression this tracker prevents.
  const raw = orderZaicodeProjectSections(["c", "a", "b"], {
    prefs: PREFS,
    now: finish + 500,
    liveOf: (key) => state.get(key),
  }).flatMap((section) => section.keys);
  assert.deepEqual(raw, ["a", "b", "c"]);

  // Past the hold the project leaves LIVE and returns to its manual place.
  assert.deepEqual(pass(finish + 120_001), ["b", "c", "a"]);

  // Starting a new run later brings it back to the top.
  state.set("a", live({ running: 1, since: finish + 200_000, lastActivityAt: finish + 200_000 }));
  assert.deepEqual(pass(finish + 200_000), ["a", "b", "c"]);
});

test("advanceZaicodeLiveEpisodes keeps, drops and renews episode starts", () => {
  const isLive = (key: string) => key !== "idle";
  const startedAt = (key: string) => (key === "fresh" ? NOW - 10 : key === "bogus" ? 0 : NOW - 100);
  const keys = ["a", "fresh", "bogus", "idle"];

  const first = advanceZaicodeLiveEpisodes(new Map(), keys, isLive, startedAt, NOW);
  assert.deepEqual([...first.keys()].sort(), ["a", "bogus", "fresh"]);
  assert.equal(first.get("a"), NOW - 100);
  assert.equal(first.get("fresh"), NOW - 10);
  assert.equal(first.get("bogus"), NOW, "a missing start falls back to now");

  // Staying live keeps the recorded start even when startedAt would move.
  const second = advanceZaicodeLiveEpisodes(
    first,
    keys,
    isLive,
    () => NOW - 5,
    NOW + 1_000,
  );
  assert.equal(second.get("a"), NOW - 100);

  // Leaving LIVE forgets the episode; a later start records a new one.
  const third = advanceZaicodeLiveEpisodes(
    second,
    keys.filter((key) => key !== "a"),
    isLive,
    () => NOW - 5,
    NOW + 2_000,
  );
  assert.equal(third.has("a"), false);
  const fourth = advanceZaicodeLiveEpisodes(third, keys, isLive, () => NOW + 1_500, NOW + 2_000);
  assert.equal(fourth.get("a"), NOW + 1_500, "a new episode gets its new start");
});

test("isZaicodeProjectLiveNow keeps the existing LIVE membership rules", () => {
  assert.equal(isZaicodeProjectLiveNow(undefined, PREFS, NOW), false);
  assert.equal(isZaicodeProjectLiveNow(live({ running: 1 }), PREFS, NOW), true);
  assert.equal(isZaicodeProjectLiveNow(live({ waiting: 1 }), PREFS, NOW), true);
  assert.equal(
    isZaicodeProjectLiveNow(live({ waiting: 1 }), { ...PREFS, liveIncludeWaiting: false }, NOW),
    false,
  );
  assert.equal(isZaicodeProjectLiveNow(live({ lastActivityAt: NOW - 60_000 }), PREFS, NOW), true);
  assert.equal(isZaicodeProjectLiveNow(live({ lastActivityAt: NOW - 180_000 }), PREFS, NOW), false);
  assert.equal(
    isZaicodeProjectLiveNow(
      live({ lastActivityAt: NOW - 3_600_000 }),
      { ...PREFS, liveRemainInPosition: true },
      NOW,
    ),
    true,
  );
});

test("real run data: two working projects keep their order while both streams advance", () => {
  const clock = new ZaicodeRunClock();
  const task = (id: string, at: number): ZCodeTaskMeta =>
    attachTaskListRowActivity(
      {
        taskId: id,
        title: id,
        workspacePath: "C:/p/a",
        createdAt: NOW - 86_400_000,
        updatedAt: at,
        mode: "build",
        traceId: "t",
      } as ZCodeTaskMeta,
      { phase: "running", lastActivityAt: at, hasBackgroundWork: false },
    );

  // First observation pins each project's working-streak start.
  let liveA = projectLiveOf([task("a", NOW - 1_000)], [0.1], clock, NOW);
  let liveB = projectLiveOf([task("b", NOW - 500)], [0.5], clock, NOW);
  for (let tick = 1; tick <= 30; tick += 1) {
    const now = NOW + tick * TICK;
    // Whichever project ranks lower gets the newest event this tick.
    liveA = projectLiveOf([task("a", tick % 2 === 0 ? now : now - 1_000)], [0.1], clock, now);
    liveB = projectLiveOf([task("b", tick % 2 === 0 ? now - 1_000 : now)], [0.5], clock, now);
    const order = orderZaicodeProjectSections(["a", "b"], {
      prefs: PREFS,
      now,
      liveOf: (key) => (key === "a" ? liveA : liveB),
    }).flatMap((section) => section.keys);
    assert.deepEqual(order, ["b", "a"], `tick ${tick}: the stream swapped two working projects`);
  }
});
