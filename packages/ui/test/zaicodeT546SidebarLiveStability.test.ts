import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_SIDEBAR_DEFAULT_PREFS,
  orderZaicodeProjectSections,
  type ZaicodeProjectLive,
} from "../src/zaicode/zaicodeSidebarPrefs.js";
import {
  buildProjectOrganizationView,
  isFolderHidingRows,
  orderSectionTabs,
} from "../src/zaicode/zaicodeProjectOrganization.js";
import {
  ZAICODE_ORGANIZATION_DEFAULTS,
  type ZaicodeProjectOrganization,
} from "../src/zaicode/zaicodeProjectFolders.js";

// T-546 / SRC-388+SRC-389: "the sidebar repeatedly appears to expand/reveal
// every project folder in a cascading domino effect, approximately once per
// second ... The operator is not clicking folders or changing projects."
//
// The sidebar has no DOM harness (no jsdom / testing-library in this package),
// so this file carries the two halves of the SRC-389 acceptance contract that
// can be made deterministic here:
//
//  1. a 100-update live stream over the real ordering/folder planes, asserting
//     nothing about expansion, folder collapse, section membership or row
//     visibility moves on its own -- only the ranking inside a section may
//     change, because that is what the operator asked live ordering to do;
//  2. source-wiring assertions that a data-only refresh cannot replay the
//     Collapsible reveal: the row keys and the expansion decision come from
//     static identity, and the scroller keeps scroll anchoring off only while
//     a drag is moving nodes.
//
// Anything the browser owns (real mounts, computed heights, animation frames)
// stays out of reach on purpose: no new dependency is added for one ticket.

const source = (path: string): string =>
  readFileSync(join(import.meta.dirname, "../src", path), "utf8").replace(/\r\n/g, "\n");

const NOW = 1_700_000_000_000;

// The operator's own sidebar settings, read from
// %APPDATA%\ZAICODE\zaicode-private-settings.json (`zaicode-sidebar-prefs-v1`).
const OPERATOR_PREFS = {
  ...ZAICODE_SIDEBAR_DEFAULT_PREFS,
  liveFirst: true,
  liveScope: "slot" as const,
  liveOrder: "closest" as const,
  liveHoldMs: 120_000,
  liveIncludeWaiting: true,
  hideEmptySlots: true,
  slots: true,
  defaultSlot: "MAIN0",
  collapsedSlots: ["SIDE2"],
};

const SLOT_OF: Record<string, (typeof ZAICODE_SIDEBAR_DEFAULT_PREFS)["defaultSlot"]> = (() => {
  const groups: Record<string, (typeof ZAICODE_SIDEBAR_DEFAULT_PREFS)["defaultSlot"]> = {};
  // The live fixture keys all sit in MAIN0 so the ranking test has one section
  // that genuinely reorders; the quiet keys fill three more slots.
  for (let index = 0; index < 8; index += 1) groups[`p${String(index).padStart(2, "0")}`] = "MAIN0";
  for (let index = 8; index < 14; index += 1) groups[`p${String(index).padStart(2, "0")}`] = "MAIN1";
  for (let index = 14; index < 20; index += 1) groups[`p${String(index).padStart(2, "0")}`] = "SIDE0";
  for (let index = 20; index < 30; index += 1) groups[`p${String(index).padStart(2, "0")}`] = "SIDE1";
  return groups;
})();

const PREFS = { ...OPERATOR_PREFS, groups: SLOT_OF };

const KEYS = Object.keys(SLOT_OF);

/** One live reading, mimicking the fields `projectLiveOf` produces. */
function liveOf(tick: number): (key: string) => ZaicodeProjectLive | undefined {
  return (key) => {
    const index = KEYS.indexOf(key);
    if (index < 0) return undefined;
    // Six projects run for the whole stream with a climbing ratio; their
    // ranking therefore changes on nearly every tick (`liveOrder: "closest"`).
    if (index < 6) {
      const ratio = ((tick % 10) + 1) / 10;
      return {
        running: 1,
        waiting: 0,
        ratio,
        lastActivityAt: NOW + tick * 1_000,
        since: NOW + tick * 1_000,
      } as ZaicodeProjectLive;
    }
    // One project waits for the operator from tick 20 on and drops out again at
    // tick 60: a LIVE membership transition in both directions.
    if (index === 6) {
      const waiting = tick >= 20 && tick < 60 ? 1 : 0;
      return {
        running: 0,
        waiting,
        ratio: 0,
        lastActivityAt: NOW + tick * 1_000,
        since: 0,
      } as ZaicodeProjectLive;
    }
    // One project finishes, then leaves the grace hold, then comes back.
    if (index === 7) {
      const last = tick < 40 ? NOW + 5_000 : NOW - 10 * 60_000;
      return {
        running: tick >= 70 ? 1 : 0,
        waiting: 0,
        ratio: 0,
        lastActivityAt: tick >= 70 ? NOW + tick * 1_000 : last,
        since: 0,
      } as ZaicodeProjectLive;
    }
    return {
      running: 0,
      waiting: 0,
      ratio: 0,
      lastActivityAt: NOW - 24 * 3_600_000,
      since: 0,
    } as ZaicodeProjectLive;
  };
}

function sectionsAt(tick: number): ReturnType<typeof orderZaicodeProjectSections<string>> {
  return orderZaicodeProjectSections(KEYS, {
    prefs: PREFS,
    liveOf: liveOf(tick),
    now: NOW + tick * 1_000,
  });
}

test("100 live updates never move a project out of its slot section", () => {
  const baseline = sectionsAt(0);
  const baselineSection = new Map<string, string | null>();
  for (const section of baseline) {
    for (const key of section.keys) baselineSection.set(key, section.group);
  }
  const baselineGroups = baseline.map((section) => section.group).join(",");

  for (let tick = 1; tick < 100; tick += 1) {
    const sections = sectionsAt(tick);
    assert.equal(
      sections.map((section) => section.group).join(","),
      baselineGroups,
      `tick ${tick}: the section list itself changed, which remounts the keyed section Fragment`,
    );
    for (const section of sections) {
      for (const key of section.keys) {
        assert.equal(
          baselineSection.get(key),
          section.group,
          `tick ${tick}: ${key} changed section, which unmounts and remounts its row`,
        );
      }
    }
  }
});

test("100 live updates keep every section a permutation of its own projects", () => {
  const baseline = new Map<string, string[]>();
  for (const section of sectionsAt(0)) {
    baseline.set(section.group ?? "all", [...section.keys].sort());
  }
  for (let tick = 0; tick < 100; tick += 1) {
    for (const section of sectionsAt(tick)) {
      assert.deepEqual(
        [...section.keys].sort(),
        baseline.get(section.group ?? "all"),
        `tick ${tick}: section ${section.group ?? "all"} gained or lost a project`,
      );
      assert.equal(
        new Set(section.keys).size,
        section.keys.length,
        `tick ${tick}: a project was emitted twice`,
      );
    }
  }
});

test("live ranking moves inside a section, and only there", () => {
  const first = sectionsAt(0).flatMap((section) => section.keys);
  const movingTick = Array.from({ length: 100 }, (_, tick) => tick).find((tick) => {
    const later = sectionsAt(tick).flatMap((section) => section.keys).join(",");
    return later !== first.join(",");
  });
  assert.notEqual(
    movingTick,
    undefined,
    "the fixture is supposed to exercise live reordering inside MAIN0",
  );
  const sections = sectionsAt(movingTick!);
  const main0 = sections.find((section) => section.group === "MAIN0");
  assert.ok(main0 && main0.keys.length > 6, "MAIN0 must hold the running fixture rows");
  assert.notEqual(
    main0!.keys.join(","),
    sectionsAt(0)
      .find((section) => section.group === "MAIN0")!
      .keys.join(","),
    "closest-ordering must reorder the running rows inside their own section",
  );
});

const ORGANIZATION: ZaicodeProjectOrganization = {
  ...ZAICODE_ORGANIZATION_DEFAULTS,
  ids: Object.fromEntries(KEYS.map((key) => [key, `project-${key}`])),
  folders: [
    { id: "folder-alpha", name: "Alpha", order: 0, collapsed: false },
    { id: "folder-beta", name: "Beta", order: 1, collapsed: true },
  ],
  membership: {
    "project-p00": "folder-alpha",
    "project-p01": "folder-beta",
    "project-p02": "folder-beta",
  },
  pins: {},
};

const projectIdOf = (tab: { workspacePath: string }) => `project-${tab.workspacePath}`;

function folderStateAt(tick: number) {
  const sections = sectionsAt(tick).map((section) => ({
    group: section.group,
    folded: false,
    tabs: section.keys.map((key) => ({ workspacePath: key })),
  }));
  const view = buildProjectOrganizationView(ORGANIZATION, sections, projectIdOf);
  return {
    hidden: view.folders.map((folder) => [folder.folder?.id ?? "unfiled", isFolderHidingRows(folder)] as const),
    counts: view.folders.map((folder) => [folder.folder?.id ?? "unfiled", folder.count] as const),
    collapsed: view.folders.map((folder) => [folder.folder?.id ?? "unfiled", folder.collapsed] as const),
  };
}

test("a collapsed folder keeps hiding exactly the same rows through 100 live updates", () => {
  const baseline = folderStateAt(0);
  assert.deepEqual(
    baseline.hidden,
    [
      ["unfiled", false],
      ["folder-alpha", false],
      ["folder-beta", true],
    ],
    "fixture sanity: only the collapsed real folder hides rows",
  );
  for (let tick = 1; tick < 100; tick += 1) {
    const current = folderStateAt(tick);
    assert.deepEqual(current.hidden, baseline.hidden, `tick ${tick}: a folder started or stopped hiding rows`);
    assert.deepEqual(current.counts, baseline.counts, `tick ${tick}: a folder count changed`);
    assert.deepEqual(current.collapsed, baseline.collapsed, `tick ${tick}: a folder collapse state changed`);
  }
});

test("a data-only refresh cannot change the pinned-first permutation", () => {
  const tabs = KEYS.map((key) => ({ id: `project-${key}` }));
  const once = orderSectionTabs(tabs, () => false);
  assert.deepEqual(
    once.map((tab) => tab.id),
    tabs.map((tab) => tab.id),
    "with no pins the caller's order is returned as-is",
  );
  assert.deepEqual(
    orderSectionTabs(tabs, () => false).map((tab) => tab.id),
    once.map((tab) => tab.id),
    "repeating the data-only refresh must not reshuffle anything",
  );
});

test("the sidebar scroller keeps scroll anchoring for data-only refreshes", () => {
  const sidebar = source("WorkspaceSidebar.tsx");
  assert.match(
    sidebar,
    /overflowAnchor: activeWorkspaceDragId \? "none" : "auto"/,
    "T-546: live refreshes must not opt out of scroll anchoring",
  );
  assert.match(
    sidebar,
    /const workspaceScrollMaskStyle = useMemo<CSSProperties>\(\(\) => \{[\s\S]*?if \(isZaicodeProductMode\(\)\) \{/,
    "the anchoring decision belongs to the ZAICODE branch",
  );
});

test("row and section keys are built from static identity, never from live data", () => {
  const sidebar = source("WorkspaceSidebar.tsx");
  assert.match(sidebar, /<Fragment key=\{section\.group \?\? "all"\}>/);
  assert.match(sidebar, /<Fragment key=\{tab\.id\}>/);
  assert.doesNotMatch(
    sidebar,
    /key=\{[^}]*zaicodeProjectLive[^}]*\}/,
    "a live-derived key would remount every row on every poll",
  );
  assert.doesNotMatch(
    sidebar,
    /key=\{[^}]*(?:ratio|running|waiting|lastActivityAt)[^}]*\}/,
    "a poll-derived key would remount every row on every poll",
  );
});

test("row visibility is decided by folder state alone", () => {
  const sidebar = source("WorkspaceSidebar.tsx");
  assert.match(
    sidebar,
    /hidden: view \? isFolderHidingRows\(view\) : false,/,
    "a live-derived `hidden` would unmount and remount the row",
  );
  assert.doesNotMatch(
    sidebar,
    /hidden:\s[^\n]*(?:zaicodeProjectLive|running|waiting|ratio)/,
    "row hiding must not consult live data",
  );
});

test("the only expand-all call site is the operator's own toggle", () => {
  const sidebar = source("WorkspaceSidebar.tsx");
  assert.equal(
    sidebar.split("expandAllWorkspaceTabs(workspacePaths)").length - 1,
    1,
    "a second call site would expand rows without a click",
  );
  assert.match(
    sidebar,
    /const handleToggleAllTaskGroups[\s\S]*?expandAllWorkspaceTabs\(workspacePaths\)/,
    "the single call site belongs to the operator's toggle-all handler",
  );
});

test("a remounted row cannot replay the reveal keyframe", () => {
  const item = source("WorkspaceSidebarItem.tsx");
  // Armed only by a real state change; a fresh mount leaves it false.
  assert.match(
    item,
    /const previousExpandedRef = useRef\(isExpanded\);[\s\S]*?if \(previousExpandedRef\.current !== isExpanded\) \{[\s\S]*?revealArmedRef\.current = true;/,
    "the row must arm its reveal animation on a real toggle, not on mount",
  );
  assert.match(
    item,
    /<CollapsibleContent animationEnabled=\{revealArmed\}>/,
    "the row must hand the mount guard to the collapsible content",
  );

  const collapsible = source("components/ui/collapsible.tsx");
  assert.match(
    collapsible,
    /animationEnabled = true,/,
    "the primitive stays animated for every existing caller by default",
  );
  assert.match(
    collapsible,
    /animationName: "none"/,
    "a suppressed reveal must beat the data-state keyframes, which only inline style guarantees",
  );
});
