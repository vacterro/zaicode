import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_INTERFACE_AREA_IDS,
  ZAICODE_INTERFACE_AREAS,
  ZAICODE_INTERFACE_FIELDS,
  ZAICODE_INTERFACE_LEVEL_KEY,
  ZAICODE_INTERFACE_LEVEL_PATCHES,
  ZAICODE_INTERFACE_LEVELS,
  seedZaicodeInterfaceLevel,
  type ZaicodeInterfaceArea,
} from "../src/zaicode/zaicodeInterfaceLevels.js";
import {
  ZAICODE_FOOTER_TOOLS,
  ZAICODE_HEADER_TOOLS,
  ZAICODE_NAV_ITEMS,
  ZAICODE_TITLE_TOOLS,
} from "../src/zaicode/zaicodeLayoutDefs.js";

/** T-802: a level is an amount of interface. It is data, it can be taken back, and it starts nothing. */
class MemoryStorage {
  private readonly values = new Map<string, string>();
  writes = 0;
  constructor(entries: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(entries)) this.values.set(key, value);
  }
  get length() {
    return this.values.size;
  }
  key = (index: number) => [...this.values.keys()][index] ?? null;
  getItem = (key: string) => this.values.get(key) ?? null;
  setItem = (key: string, value: string) => {
    this.writes += 1;
    this.values.set(key, value);
  };
  removeItem = (key: string) => void this.values.delete(key);
  clear = () => this.values.clear();
  dump = () => Object.fromEntries([...this.values].sort(([a], [b]) => a.localeCompare(b)));
}

// The operator's own installation: a layout, a hidden panel, and settings no level may touch.
const OWN = {
  [ZAICODE_INTERFACE_AREAS.bars]: JSON.stringify({
    headerTools: [
      { id: "usage", visible: false },
      { id: "timers", visible: true },
      { id: "back", visible: true },
    ],
  }),
  [ZAICODE_INTERFACE_AREAS.sidebar]: JSON.stringify({ slots: true, mine: "kept" }),
  [ZAICODE_INTERFACE_AREAS.panels]: JSON.stringify({
    queueView: "list",
    autoRetry: { enabled: true },
    routing: "router-a",
  }),
  "zaicode-auto-goal-v1": JSON.stringify({ enabled: true, reviewer: "x" }),
};
const storage = new MemoryStorage(OWN);
(globalThis as { localStorage?: unknown }).localStorage = storage;
const {
  useZaicodeInterfaceLevelState: state,
  zaicodeInterfaceAreaPrint,
  zaicodeInterfaceEditedAreas,
} = await import("../src/zaicode/zaicodeInterfaceLevelStore.js");
const { zaicodeCalmViewMarker } = await import("../src/zaicode/zaicodeCalmViews.js");
const { readZaicodeSetting } = await import("../src/zaicode/zaicodeSettingsSnapshot.js");
const { useZaicodeLayout } = await import("../src/zaicode/zaicodeLayoutPrefs.js");
const { useZaicodeUiPrefs } = await import("../src/zaicode/zaicodeUiPrefs.js");
const { useZaicodeSidebarPrefs } = await import("../src/zaicode/zaicodeSidebarPrefs.js");
const { useZaicodeComposerPrefs } = await import("../src/zaicode/zaicodeComposerPrefs.js");
/** What the window reads: the stored family, or the release default where nothing is stored. */
const read = (area: ZaicodeInterfaceArea) =>
  JSON.parse(readZaicodeSetting(ZAICODE_INTERFACE_AREAS[area]) ?? "{}") as Record<string, unknown>;
/** The operator's own order; a button this build adds stands between them and moves none. */
const ownTools = () =>
  useZaicodeLayout
    .getState()
    .headerTools.map(({ id }) => id)
    .filter((id) => ["usage", "timers", "back"].includes(id));
const edited = () =>
  zaicodeInterfaceEditedAreas(state.getState().level, {
    bars: useZaicodeLayout.getState() as never,
    sidebar: useZaicodeSidebarPrefs.getState() as never,
    composer: useZaicodeComposerPrefs.getState() as never,
    panels: useZaicodeUiPrefs.getState() as never,
  });

test("T802-P1: every level names every button, so a hidden one is hidden on purpose and stays findable", () => {
  const bars = {
    headerTools: ZAICODE_HEADER_TOOLS,
    navItems: ZAICODE_NAV_ITEMS,
    footerTools: ZAICODE_FOOTER_TOOLS,
    titleTools: ZAICODE_TITLE_TOOLS,
  };
  for (const level of ZAICODE_INTERFACE_LEVELS) {
    for (const [bar, defs] of Object.entries(bars)) {
      const list = ZAICODE_INTERFACE_LEVEL_PATCHES[level].bars[bar] as { id: string }[];
      const named = list
        .map(({ id }) => id)
        .filter((id) => !id.startsWith("group:"))
        .sort();
      assert.deepEqual(named, defs.map(({ id }) => id as string).sort(), `${level}/${bar}`);
    }
  }
});

test("T802-P2: the levels set the same fields, all of them about what is drawn", () => {
  for (const level of ZAICODE_INTERFACE_LEVELS) {
    for (const area of ZAICODE_INTERFACE_AREA_IDS) {
      assert.deepEqual(
        Object.keys(ZAICODE_INTERFACE_LEVEL_PATCHES[level][area]).sort(),
        [...ZAICODE_INTERFACE_FIELDS[area]].sort(),
        `${level}/${area}`,
      );
    }
  }
  const fields = Object.values(ZAICODE_INTERFACE_FIELDS).flat();
  assert.deepEqual(
    fields.filter((name) =>
      /retry|rout|schedul|polic|permission|concurren|model|quality|goalOn|enabled/i.test(name),
    ),
    [],
    "no level writes what running work does",
  );
});

test("T802-P3: each level shows more than the one before", () => {
  const shown = (level: (typeof ZAICODE_INTERFACE_LEVELS)[number]) =>
    ["headerTools", "navItems", "footerTools", "titleTools"].flatMap((bar) =>
      (
        ZAICODE_INTERFACE_LEVEL_PATCHES[level].bars[bar] as { visible: boolean; group?: string }[]
      ).filter((entry) => entry.visible && !entry.group),
    ).length;
  const [simple, advanced, expert] = ZAICODE_INTERFACE_LEVELS.map(shown);
  assert.ok(simple! < advanced! && advanced! < expert!, `${simple} < ${advanced} < ${expert}`);
  assert.ok(simple! <= 14, `${simple} controls are always there in Simple`);
});

test("T802-P4: only a storage that never held a setting starts Simple", () => {
  const empty = new MemoryStorage({ "unrelated-page": "1" });
  const shipped = {
    [ZAICODE_INTERFACE_AREAS.panels]: JSON.stringify({ queueView: "list", other: 7 }),
  };
  assert.equal(seedZaicodeInterfaceLevel(empty, shipped), true);
  assert.deepEqual(JSON.parse(empty.getItem(ZAICODE_INTERFACE_LEVEL_KEY)!), {
    level: "simple",
    previous: null,
  });
  const panels = JSON.parse(empty.getItem(ZAICODE_INTERFACE_AREAS.panels)!);
  assert.deepEqual(
    [panels.queueView, panels.other],
    ["summary", 7],
    "the release default stays where Simple is silent",
  );
  assert.equal(seedZaicodeInterfaceLevel(empty, shipped), false, "once");
  for (const key of ["zaicode-palette", "zcode-theme", "ZAICODE-x"]) {
    const used = new MemoryStorage({ [key]: "1" });
    assert.equal(seedZaicodeInterfaceLevel(used, {}), false, key);
    assert.equal(used.writes, 0, `${key}: an existing installation is not written to`);
  }
});

test("T802-P5: an existing installation opens as it was but for the two rows T-51 folds, with no level and nothing to take back", () => {
  const { sidebar, panels } = ZAICODE_INTERFACE_AREAS;
  assert.deepEqual(
    storage.dump(),
    new MemoryStorage({
      ...OWN,
      [sidebar]: JSON.stringify({ ...JSON.parse(OWN[sidebar]!), projectToolsView: "menu" }),
      [panels]: JSON.stringify({ ...JSON.parse(OWN[panels]!), transcriptFilterView: "menu" }),
      [zaicodeCalmViewMarker(sidebar)]: "1",
      [zaicodeCalmViewMarker(panels)]: "1",
    }).dump(),
  );
  assert.equal(state.getState().level, null);
  assert.equal(state.getState().previous, null);
  assert.deepEqual(edited(), []);
  assert.deepEqual(ownTools(), ["usage", "timers", "back"]);
});

test("T802-P6: a level is applied at once and one click brings the old interface back", () => {
  const before = ZAICODE_INTERFACE_AREA_IDS.map(read);
  state.getState().apply("simple");
  assert.equal(state.getState().level, "simple");
  assert.deepEqual(edited(), []);
  assert.equal(
    useZaicodeUiPrefs.getState().queueView,
    "summary",
    "the open window, not the next start",
  );
  assert.deepEqual(read("panels").autoRetry, { enabled: true });
  assert.equal(read("panels").routing, "router-a");
  assert.equal(read("sidebar").mine, "kept");
  assert.equal(storage.getItem("zaicode-auto-goal-v1"), OWN["zaicode-auto-goal-v1"]);
  state.getState().restore();
  assert.equal(state.getState().level, null);
  ZAICODE_INTERFACE_AREA_IDS.forEach((area, index) => {
    assert.equal(
      zaicodeInterfaceAreaPrint(area, read(area)),
      zaicodeInterfaceAreaPrint(area, before[index]!),
      area,
    );
    for (const [field, value] of Object.entries(before[index]!))
      assert.deepEqual(read(area)[field], value, field);
  });
  assert.deepEqual(ownTools(), ["usage", "timers", "back"]);
  state.getState().restore();
  assert.equal(state.getState().level, "simple", "and once more forth");
});

test("T802-P7: an edit is named by its area, and that area alone goes back", () => {
  state.getState().apply("advanced");
  const footer = useZaicodeLayout
    .getState()
    .footerTools.map((entry) => ({ ...entry, visible: false }));
  useZaicodeLayout.getState().setFooterTools(footer as never);
  assert.deepEqual(edited(), ["bars"]);
  const composer = storage.getItem(ZAICODE_INTERFACE_AREAS.composer);
  state.getState().resetArea("bars");
  assert.deepEqual(edited(), []);
  assert.equal(storage.getItem(ZAICODE_INTERFACE_AREAS.composer), composer);
  state.getState().restore();
  assert.deepEqual(edited(), ["bars"], "the edit itself can be brought back");
});

test("T802-P8: unfolding a group is not an edit of the level", () => {
  state.getState().apply("simple");
  const group = useZaicodeLayout.getState().navItems.find((entry) => entry.id === "group:more")!;
  assert.equal(group.mode, "inline");
  useZaicodeLayout.getState().setGroupOpen("nav", "group:more", true);
  assert.deepEqual(edited(), []);
  assert.equal(useZaicodeLayout.getState().undoStack.length, 0);
});
