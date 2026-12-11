import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_SIDEBAR_DEFAULT_PREFS,
  orderZaicodeProjectSections,
  type ZaicodeProjectLive,
} from "../src/zaicode/zaicodeSidebarPrefs.js";
import { orderSectionTabs } from "../src/zaicode/zaicodeProjectOrganization.js";
import {
  persistWorkspaceExpandedPreference,
  readWorkspaceExpansionState,
  resolveExpandedWorkspacePaths,
} from "../src/lib/workspaceExpansionPreference.js";

// T-547 / SRC-389 Waves 4-5: "Background updates must never animate the entire
// sidebar. The user controls expansion and collapse. The application controls
// data updates."
//
// T-546 already pinned the 100-update invariant, the folder plane and the
// reveal/anchor wiring. This file carries the rest of the operator's contract
// that is expressible without a DOM harness (this package has no jsdom /
// testing-library):
//
//  * expansion preferences survive a reload/reconnect and are written only when
//    the user actually changes them;
//  * live status still flows through the quiet path -- a fix that freezes the
//    ranking would be a different bug;
//  * the same invariance holds at the 1 s heartbeat, at the 15 s supervisor
//    cadence and with simultaneous multi-project updates;
//  * pinned-first ordering cannot drift;
//  * the sidebar owns no scroll write and no expansion persistence call.

const source = (path: string): string =>
  readFileSync(join(import.meta.dirname, "../src", path), "utf8").replace(/\r\n/g, "\n");

const NOW = 1_700_000_000_000;

function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial));
  const writes: { key: string; value: string }[] = [];
  return {
    writes,
    read: (key: string) => entries.get(key) ?? null,
    storage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writes.push({ key, value });
        entries.set(key, value);
      },
    },
  };
}

const EXPANSION_KEY = "zcode-workspace-expansion";

test("a reload reproduces the settled expansion set instead of expanding everything", () => {
  const memory = memoryStorage({
    [EXPANSION_KEY]: JSON.stringify({ "/w/alpha": true, "/w/beta": false, "/w/gamma": true }),
  });
  const state = readWorkspaceExpansionState(memory.storage);
  const restored = resolveExpandedWorkspacePaths(
    ["/w/alpha", "/w/beta", "/w/gamma", "/w/new"],
    state,
  );

  assert.equal(restored.has("/w/beta"), false, "a project the operator collapsed must stay collapsed");
  assert.equal(restored.has("/w/alpha"), true);
  assert.equal(restored.has("/w/gamma"), true);
  assert.equal(restored.has("/w/new"), true, "a project with no record opens expanded, as before");
  assert.equal(restored.size, 3);
});

test("repeating the same expansion preference writes nothing", () => {
  const memory = memoryStorage();

  persistWorkspaceExpandedPreference("/w/alpha", true, memory.storage);
  assert.equal(memory.writes.length, 1, "the first change must persist");

  for (let repeat = 0; repeat < 20; repeat += 1) {
    persistWorkspaceExpandedPreference("/w/alpha", true, memory.storage);
  }
  assert.equal(
    memory.writes.length,
    1,
    "a refresh that re-asserts the same expansion must not write again",
  );

  persistWorkspaceExpandedPreference("/w/alpha", false, memory.storage);
  assert.equal(memory.writes.length, 2, "a real user collapse must persist");

  persistWorkspaceExpandedPreference("/w/beta", true, memory.storage);
  assert.equal(memory.writes.length, 3);
  assert.deepEqual(readWorkspaceExpansionState(memory.storage), {
    "/w/alpha": false,
    "/w/beta": true,
  });
});

test("expansion persistence is reachable only from the store, never from a render path", () => {
  for (const file of [
    "WorkspaceSidebar.tsx",
    "WorkspaceSidebarItem.tsx",
    "SortableWorkspaceSidebar.tsx",
  ]) {
    const text = source(file);
    assert.doesNotMatch(
      text,
      /persistWorkspaceExpandedPreference/,
      `${file} must not write expansion preferences while rendering or polling`,
    );
  }

  // The list container may read the set to derive each row's `isExpanded`; the
  // row itself must never see it, or a render could mutate expansion.
  for (const file of ["WorkspaceSidebarItem.tsx", "SortableWorkspaceSidebar.tsx"]) {
    assert.doesNotMatch(
      source(file),
      /expandedWorkspacePaths/,
      `${file} must receive expansion as an isExpanded prop, not as a mutable set`,
    );
  }

  const store = source("store/tabStore.ts");
  assert.match(
    store,
    /persistWorkspaceExpandedPreference\(path, nextExpanded, storage\)/,
    "the user toggle inside the store owns the persisted write",
  );
});

const LIVE_KEYS = ["/w/beta", "/w/gamma", "/w/alpha"];

const LIVE_PREFS = {
  ...ZAICODE_SIDEBAR_DEFAULT_PREFS,
  slots: false,
  liveFirst: true,
  liveOrder: "recent" as const,
  liveHoldMs: 1_000,
  liveIncludeWaiting: true,
  liveRemainInPosition: false,
};

function liveOf(
  state: { running?: boolean; waiting?: boolean; lastActivityAt?: number } | undefined,
): ZaicodeProjectLive | undefined {
  if (!state) return undefined;
  return {
    running: state.running ? 1 : 0,
    waiting: state.waiting ? 1 : 0,
    ratio: 0,
    lastActivityAt: state.lastActivityAt ?? 0,
    since: 0,
  };
}

const orderAt = (
  live: Record<string, { running?: boolean; waiting?: boolean; lastActivityAt?: number }>,
  now: number,
): string[] =>
  orderZaicodeProjectSections(LIVE_KEYS, {
    prefs: LIVE_PREFS,
    liveOf: (key) => liveOf(live[key]),
    now,
  }).flatMap((section) => section.keys);

test("live status still flows through the quiet path", () => {
  const idle = Object.fromEntries(
    LIVE_KEYS.map((key) => [key, { lastActivityAt: NOW - 24 * 3_600_000 }]),
  );

  assert.deepEqual(orderAt(idle, NOW), LIVE_KEYS, "with nothing live the manual order stands");

  const running = { ...idle, "/w/alpha": { running: true, lastActivityAt: NOW } };
  assert.deepEqual(
    orderAt(running, NOW),
    ["/w/alpha", "/w/beta", "/w/gamma"],
    "a project that starts working must rank first",
  );

  const waiting = { ...idle, "/w/gamma": { waiting: true, lastActivityAt: NOW } };
  assert.deepEqual(
    orderAt(waiting, NOW),
    ["/w/gamma", "/w/beta", "/w/alpha"],
    "a project waiting for the operator must rank first",
  );

  const finished = { ...idle, "/w/alpha": { lastActivityAt: NOW } };
  assert.deepEqual(
    orderAt(finished, NOW + 999),
    ["/w/alpha", "/w/beta", "/w/gamma"],
    "a just-finished project keeps its live rank inside the hold window",
  );
  assert.deepEqual(
    orderAt(finished, NOW + 1_001),
    LIVE_KEYS,
    "after the hold the project returns to its manual position",
  );
});

const CADENCE_KEYS = Array.from({ length: 8 }, (_, index) => `project-p0${index}`);
const CADENCE_GROUPS: Record<string, (typeof ZAICODE_SIDEBAR_DEFAULT_PREFS)["defaultSlot"]> =
  Object.fromEntries(CADENCE_KEYS.map((key, index) => [key, index < 4 ? "MAIN0" : "MAIN1"]));
const CADENCE_PREFS = {
  ...ZAICODE_SIDEBAR_DEFAULT_PREFS,
  liveFirst: true,
  liveScope: "slot" as const,
  liveOrder: "closest" as const,
  liveHoldMs: 120_000,
  liveIncludeWaiting: true,
  hideEmptySlots: true,
  slots: true,
  defaultSlot: "MAIN0" as const,
  collapsedSlots: ["SIDE2"],
  groups: CADENCE_GROUPS,
};

const cadenceLive = (tick: number, cadenceMs: number) => {
  const now = NOW + tick * cadenceMs;
  return (key: string): ZaicodeProjectLive => {
    const index = CADENCE_KEYS.indexOf(key);
    if (index >= 0 && index < 3) {
      return {
        running: 1,
        waiting: 0,
        ratio: ((tick % 10) + 1) / 10,
        lastActivityAt: now,
        since: now,
      };
    }
    if (index === 3) {
      return {
        running: 0,
        waiting: tick % 6 < 3 ? 1 : 0,
        ratio: 0,
        lastActivityAt: now,
        since: 0,
      };
    }
    return { running: 0, waiting: 0, ratio: 0, lastActivityAt: now - 24 * 3_600_000, since: 0 };
  };
};

test("the invariance holds at the 1 s heartbeat and the 15 s supervisor cadence", () => {
  for (const cadenceMs of [1_000, 15_000]) {
    const baseline = orderZaicodeProjectSections(CADENCE_KEYS, {
      prefs: CADENCE_PREFS,
      liveOf: cadenceLive(0, cadenceMs),
      now: NOW,
    });
    const baselineGroups = baseline.map((section) => section.group ?? "all").join(",");
    const baselineMembers = new Map(
      baseline.map((section) => [
        section.group ?? "all",
        [...section.keys].sort().join(","),
      ]),
    );
    const baselineSectionOf = new Map<string, string>();
    for (const section of baseline) {
      for (const key of section.keys) baselineSectionOf.set(key, section.group ?? "all");
    }

    for (let tick = 1; tick < 100; tick += 1) {
      const sections = orderZaicodeProjectSections(CADENCE_KEYS, {
        prefs: CADENCE_PREFS,
        liveOf: cadenceLive(tick, cadenceMs),
        now: NOW + tick * cadenceMs,
      });
      assert.equal(
        sections.map((section) => section.group ?? "all").join(","),
        baselineGroups,
        `${cadenceMs}ms tick ${tick}: the section list changed`,
      );
      for (const section of sections) {
        const group = section.group ?? "all";
        assert.equal(
          [...section.keys].sort().join(","),
          baselineMembers.get(group),
          `${cadenceMs}ms tick ${tick}: section ${group} gained or lost a project`,
        );
        for (const key of section.keys) {
          assert.equal(
            baselineSectionOf.get(key),
            group,
            `${cadenceMs}ms tick ${tick}: ${key} moved to another section`,
          );
        }
      }
    }
  }
});

test("simultaneous multi-project updates keep every section membership fixed", () => {
  const baseline = orderZaicodeProjectSections(CADENCE_KEYS, {
    prefs: CADENCE_PREFS,
    liveOf: cadenceLive(0, 1_000),
    now: NOW,
  });
  const sectionOf = new Map<string, string>();
  for (const section of baseline) {
    for (const key of section.keys) sectionOf.set(key, section.group ?? "all");
  }

  for (let tick = 1; tick < 100; tick += 1) {
    const now = NOW + tick * 1_000;
    const sections = orderZaicodeProjectSections(CADENCE_KEYS, {
      prefs: CADENCE_PREFS,
      // Three projects change state on the same tick, every tick.
      liveOf: (key) => {
        const index = CADENCE_KEYS.indexOf(key);
        const running = index >= 0 && index < 5 && (tick + index) % 3 !== 0;
        return {
          running: running ? 1 : 0,
          waiting: index === 5 && tick % 4 === 0 ? 1 : 0,
          ratio: running ? ((tick + index) % 10) / 10 : 0,
          lastActivityAt: running ? now : now - 10 * 60_000,
          since: running ? now : 0,
        };
      },
      now,
    });
    for (const section of sections) {
      for (const key of section.keys) {
        assert.equal(
          sectionOf.get(key),
          section.group ?? "all",
          `tick ${tick}: simultaneous updates moved ${key}`,
        );
      }
    }
  }
});

test("pinned projects stay first through 100 polls", () => {
  const pinned = new Set(["project-p06", "project-p07"]);
  const tabs = CADENCE_KEYS.map((key) => ({ id: key }));
  const baseline = orderSectionTabs(tabs, (tab) => pinned.has(tab.id));
  assert.deepEqual(
    baseline.map((tab) => tab.id),
    ["project-p06", "project-p07", "project-p00", "project-p01", "project-p02", "project-p03", "project-p04", "project-p05"],
    "pinned projects lead, the rest keep the caller's order",
  );

  for (let tick = 0; tick < 100; tick += 1) {
    // A data-only refresh may hand the pinned rows a different input order; the
    // pinned-first permutation must still not depend on it.
    const shuffled = [...tabs].reverse();
    const ordered = orderSectionTabs(shuffled, (tab) => pinned.has(tab.id));
    assert.deepEqual(
      ordered.filter((tab) => pinned.has(tab.id)).map((tab) => tab.id).sort(),
      [...pinned].sort(),
      `tick ${tick}: pinned projects lost their slot`,
    );
    assert.equal(
      ordered.findIndex((tab) => !pinned.has(tab.id)),
      2,
      `tick ${tick}: a non-pinned project pushed above the pins`,
    );
  }
});

test("the sidebar owns no scroll write and derives no layout transform from data", () => {
  for (const file of [
    "WorkspaceSidebar.tsx",
    "WorkspaceSidebarItem.tsx",
    "SortableWorkspaceSidebar.tsx",
  ]) {
    const text = source(file);
    assert.doesNotMatch(text, /scrollIntoView/, `${file} must not scroll the tree`);
    assert.doesNotMatch(text, /\bscrollTo\(/, `${file} must not move the viewport`);
    assert.doesNotMatch(text, /window\.scroll/, `${file} must not touch the window scroller`);
  }

  const sortable = source("SortableWorkspaceSidebar.tsx");
  assert.match(
    sortable,
    /const \{ attributes, listeners, setNodeRef, transform, transition, isDragging \} = useSortable\(/,
    "the row transform must come from the drag library, not from live data",
  );
  assert.doesNotMatch(
    sortable,
    /transition:\s*["'`]/,
    "a hard-coded CSS transition would slide rows on every data-only refresh",
  );
});
