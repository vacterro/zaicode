import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_FOOTER_TOOLS,
  ZAICODE_HEADER_TOOLS,
  ZAICODE_LAYOUT_UNGROUPED_IDS,
  ZAICODE_NAV_ITEMS,
  ZAICODE_TITLE_TOOLS,
} from "../src/zaicode/zaicodeLayoutDefs.js";
import {
  createZaicodeLayoutGroup,
  deleteZaicodeLayoutGroup,
  dropZaicodeLayoutEntry,
  hiddenZaicodeLayoutEntries,
  moveZaicodeLayoutEntryToGroup,
  normalizeZaicodeLayoutBar,
  pinZaicodeLayoutEntry,
  resetZaicodeLayoutEntry,
  shiftZaicodeLayoutEntry,
  ZAICODE_LAYOUT_GROUPS_MAX,
  zaicodeLayoutRows,
  type ZaicodeLayoutList,
} from "../src/zaicode/zaicodeLayoutModel.js";

/** T-802: a bar is a list of tools and groups; nothing the operator does to it can lose a tool. */
type Id = (typeof ZAICODE_HEADER_TOOLS)[number]["id"];
type List = ZaicodeLayoutList<Id>;
const DEFS = ZAICODE_HEADER_TOOLS;
const fresh = (raw: unknown = null): List => normalizeZaicodeLayoutBar(raw, DEFS);
const ids = (list: readonly { id: string }[]) => list.map((entry) => entry.id);
const tools = (list: List) =>
  ids(list)
    .filter((id) => !id.startsWith("group:"))
    .sort();
const ALL = ids(DEFS).sort();
const NOW = { working: 0, hover: false };
const face = (list: List) =>
  zaicodeLayoutRows(list, NOW).map((row) =>
    row.kind === "group" ? `${row.groupId}(${ids(row.tools).join(" ")})` : row.entry.id,
  );

/** The named tools on the bar in this order, everything else hidden around them. */
const only = (...shown: Id[]) =>
  fresh([
    ...shown.map((id) => ({ id, visible: true })),
    ...ALL.filter((id) => !shown.includes(id as Id)).map((id) => ({ id, visible: false })),
  ]);

test("T802-L1: a stored layout of any age keeps its order and gains what is new", () => {
  // Written before groups existed: no field this build added is in it.
  const old = fresh([
    { id: "search", visible: true },
    { id: "usage", visible: false },
    { id: "gone", visible: true },
  ]);
  assert.deepEqual(tools(old), ALL, "nothing is lost, nothing unknown stays");
  assert.ok(ids(old).indexOf("search") < ids(old).indexOf("usage"), "the operator's order");
  assert.equal(old.find(({ id }) => id === "usage")!.visible, false);
  assert.ok(
    old.every((entry) => !entry.group && !entry.pinned && !entry.show),
    "and no new look",
  );
  for (const junk of [null, 3, "x", {}, [null, 1, { id: 5 }, { id: "group:../x" }]]) {
    assert.deepEqual(fresh(junk), fresh(), `${JSON.stringify(junk)} reads as the default`);
  }
});

test("T802-L2: a group is made where its first tool stood, and gives it back", () => {
  const start = only("back", "search", "menu");
  const made = createZaicodeLayoutGroup(start, { label: "  Mine " }, "search")!;
  assert.equal(made.groupId, "g1");
  const grouped = moveZaicodeLayoutEntryToGroup(made.list, "menu" as Id, "g1") as List;
  const entry = grouped.find(({ id }) => id === "group:g1")!;
  assert.equal(entry.label, "Mine");
  assert.ok(face(grouped).includes("g1(search menu)"));
  assert.equal(face(grouped).indexOf("g1(search menu)"), face(start).indexOf("search"));
  const freed = deleteZaicodeLayoutGroup(grouped, "g1");
  assert.deepEqual(tools(freed), ALL);
  assert.deepEqual(face(freed), face(start), "the bar is what it was");
});

test("T802-L3: a group a file names but does not have gives its tools back to the bar", () => {
  const list = fresh([{ id: "search", visible: true, group: "lost" }]);
  assert.equal(list.find(({ id }) => id === "search")!.group, undefined);
  assert.ok(face(list).includes("search"));
});

test("T802-L4: a tool dropped on a group goes in, on a tool it takes that tool's place", () => {
  const { list } = createZaicodeLayoutGroup(fresh(), { builtin: "more" }, "back")!;
  const inside = dropZaicodeLayoutEntry(list, "search", "group:more");
  assert.ok(face(inside).includes("more(back search)"));
  const beside = dropZaicodeLayoutEntry(inside, "menu", "back");
  assert.ok(face(beside).includes("more(menu back search)"), "the group of the tool it lands on");
  const out = dropZaicodeLayoutEntry(beside, "menu", "usage");
  assert.equal(out.find(({ id }) => id === "menu")!.group, undefined);
  const nested = createZaicodeLayoutGroup(out, { label: "two" })!;
  const noNest = dropZaicodeLayoutEntry(nested.list, "group:g1", "back");
  assert.equal(
    noNest.find(({ id }) => id === "group:g1")!.group,
    undefined,
    "a group never goes into a group",
  );
  assert.deepEqual(tools(noNest), ALL);
});

test("T802-L5: the working meter stays on the bar, a pinned tool leaves its group", () => {
  assert.deepEqual([...ZAICODE_LAYOUT_UNGROUPED_IDS], ["meter"]);
  const { list } = createZaicodeLayoutGroup(fresh(), { builtin: "more" }, "back")!;
  assert.equal(
    moveZaicodeLayoutEntryToGroup(list, "meter", "more").find(({ id }) => id === "meter")!.group,
    undefined,
  );
  const pinned = pinZaicodeLayoutEntry(list, "back", true).find(({ id }) => id === "back")!;
  assert.deepEqual([pinned.pinned, pinned.group, pinned.visible], [true, undefined, true]);
});

test("T802-L6: a tool that is hidden from the bar is listed as hidden, whatever its condition", () => {
  const list = fresh([
    { id: "search", visible: false },
    { id: "timers", visible: true, when: "relevant" },
    { id: "back", visible: true, when: "relevant" },
    { id: "menu", visible: true, when: "working" },
  ]);
  assert.ok(ids(hiddenZaicodeLayoutEntries(list)).includes("search"));
  assert.equal(list.find(({ id }) => id === "back")!.when, undefined, "it would never come back");
  const shown = (context: object) =>
    zaicodeLayoutRows(list, { ...NOW, ...context }).map((row) => row.entry.id);
  assert.ok(!shown({}).includes("timers") && !shown({}).includes("menu"));
  assert.ok(shown({ relevant: new Set(["timers"]) }).includes("timers"));
  assert.ok(shown({ working: 1 }).includes("menu"));
  assert.ok(shown({ view: "full" }).includes("timers"), "Full shows what is configured");
});

test("T802-L7: there is room for a group per tool on every bar, and a file cannot ask for thousands", () => {
  for (const defs of [
    ZAICODE_HEADER_TOOLS,
    ZAICODE_NAV_ITEMS,
    ZAICODE_FOOTER_TOOLS,
    ZAICODE_TITLE_TOOLS,
  ]) {
    assert.ok(defs.length < ZAICODE_LAYOUT_GROUPS_MAX);
  }
  let list = fresh();
  for (const { id } of DEFS)
    list = createZaicodeLayoutGroup(list, { label: id }, id === "meter" ? undefined : id)!.list;
  assert.deepEqual(tools(list), ALL);
  const many = Array.from({ length: 5_000 }, (_, index) => ({
    id: `group:g${index}`,
    visible: true,
  }));
  const read = fresh(many);
  assert.equal(read.length, ZAICODE_LAYOUT_GROUPS_MAX + DEFS.length);
  assert.equal(createZaicodeLayoutGroup(read, { label: "one more" }), null);
});

test("T802-L8: moving with the keyboard steps over hidden neighbours and stops at the edge", () => {
  const list = only("back", "search");
  const moved = shiftZaicodeLayoutEntry(list, "search", -1);
  assert.deepEqual(face(moved), ["search", "back"], "one step, whatever is hidden between them");
  assert.deepEqual(shiftZaicodeLayoutEntry(moved, "search", -1), moved);
});

test("T802-L9: one entry goes back to what the build ships without touching the others", () => {
  const { list } = createZaicodeLayoutGroup(fresh(), { builtin: "more" }, "back")!;
  const named = list.map((entry) =>
    entry.id === "back" ? { ...entry, label: "Zurück", visible: false } : entry,
  );
  const reset = resetZaicodeLayoutEntry(named, "back", DEFS);
  assert.deepEqual(
    reset.find(({ id }) => id === "back"),
    { id: "back", visible: true },
  );
  assert.deepEqual(tools(reset), ALL);
});
