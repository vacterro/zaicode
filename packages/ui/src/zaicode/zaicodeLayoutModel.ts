import type { ZaicodeActionView } from "./zaicodeUiPrefs.js";
import {
  ZAICODE_LAYOUT_BUILTIN_GROUPS,
  ZAICODE_LAYOUT_FIXED_FACE_IDS,
  ZAICODE_LAYOUT_GROUP_ICONS,
  ZAICODE_LAYOUT_RELEVANT_IDS,
  ZAICODE_LAYOUT_UNGROUPED_IDS,
  type ZaicodeLayoutBuiltinGroupId,
  type ZaicodeLayoutItemDef,
} from "./zaicodeLayoutDefs.js";
import type { ZaicodeIconSlot } from "./zaicodeIconSlots.js";

/**
 * One bar's arrangement as data: which entries it has, in which order, in which
 * group, and how each one looks. Everything here is pure; the store is
 * zaicodeLayoutPrefs.ts and the bars are drawn by ZaicodeLayoutBar.tsx.
 */

/**
 * T-134: when a ticked button / line is on screen. always (the default) |
 * working (while at least one session works) | idle (while nothing works) |
 * hover (only while the pointer is over its row: a clean sidebar that still
 * has every button one move away) | relevant (T-802: only while the tool has
 * something to show, see ZAICODE_LAYOUT_RELEVANT_IDS).
 */
export const ZAICODE_LAYOUT_WHENS = ["always", "working", "idle", "hover", "relevant"] as const;
export type ZaicodeLayoutWhen = (typeof ZAICODE_LAYOUT_WHENS)[number];

/** T-802: how a button or a line is drawn. Absent = the bar's own way (icons in a row, icon + name in the menu). */
export const ZAICODE_LAYOUT_SHOWS = ["icon", "text", "both"] as const;
export type ZaicodeLayoutShow = (typeof ZAICODE_LAYOUT_SHOWS)[number];

const GROUP_PREFIX = "group:";
/** A group in a list: `group:<id>`. The id is a built-in group's or `g1`, `g2`, ... */
export type ZaicodeLayoutGroupRef = `group:${string}`;

/**
 * Groups one bar can hold: more than the fullest bar has tools, so it never stands in the
 * operator's way. It only bounds what a hand-edited or imported file can make a bar read.
 */
export const ZAICODE_LAYOUT_GROUPS_MAX = 32;

export interface ZaicodeLayoutEntry<T extends string> {
  id: T;
  visible: boolean;
  /** The operator's own name for the line (SRC-044); absent = the built-in label. */
  label?: string;
  /** T-134: absent = always. */
  when?: ZaicodeLayoutWhen;
  /** T-802: absent = the bar's own way. */
  show?: ZaicodeLayoutShow;
  /** T-802: the group this tool lives in (`more`, `g1`); absent = on the bar itself. */
  group?: string;
  /** T-802: never moves into the overflow menu before the unpinned ones, and ignores `when`. */
  pinned?: true;
  /** Groups only: unfolds in place instead of opening a menu. */
  mode?: "inline";
  /** Groups only (inline): unfolded right now. */
  open?: true;
  /** Groups only: one of ZAICODE_LAYOUT_GROUP_ICONS; absent = the group's own. */
  icon?: ZaicodeIconSlot;
}

/** A bar's list: its tools and its groups in one order. */
export type ZaicodeLayoutList<T extends string> = ZaicodeLayoutEntry<T | ZaicodeLayoutGroupRef>[];

export function normalizeZaicodeLayoutWhen(value: unknown): ZaicodeLayoutWhen {
  return ZAICODE_LAYOUT_WHENS.includes(value as ZaicodeLayoutWhen)
    ? (value as ZaicodeLayoutWhen)
    : "always";
}

export function isZaicodeLayoutGroupRef(id: string): id is ZaicodeLayoutGroupRef {
  return id.startsWith(GROUP_PREFIX);
}

export function zaicodeLayoutGroupId(ref: ZaicodeLayoutGroupRef): string {
  return ref.slice(GROUP_PREFIX.length);
}

export function zaicodeLayoutGroupRef(groupId: string): ZaicodeLayoutGroupRef {
  return `${GROUP_PREFIX}${groupId}`;
}

export function isZaicodeBuiltinGroup(groupId: string): groupId is ZaicodeLayoutBuiltinGroupId {
  return Object.prototype.hasOwnProperty.call(ZAICODE_LAYOUT_BUILTIN_GROUPS, groupId);
}

/**
 * Whether a stored entry is on screen right now (`working` = sessions working,
 * `hover` = pointer over its row, `relevant` = tools with something to show).
 *
 * SRC-113: `view: "full"` drops the conditional half of the rule, so a button
 * the operator ticked with `when: hover` is simply there. Only an unticked
 * entry stays hidden -- Full reveals what is configured, it does not add.
 */
export function isZaicodeLayoutEntryShown(
  entry: Pick<ZaicodeLayoutEntry<string>, "visible" | "when"> & { id?: string; pinned?: true },
  context: {
    working: number;
    hover: boolean;
    view?: ZaicodeActionView;
    relevant?: ReadonlySet<string>;
  },
): boolean {
  if (!entry.visible) return false;
  if (context.view === "full" || entry.pinned) return true;
  switch (normalizeZaicodeLayoutWhen(entry.when)) {
    case "working":
      return context.working > 0;
    case "idle":
      return context.working === 0;
    case "hover":
      return context.hover;
    case "relevant":
      return entry.id !== undefined && Boolean(context.relevant?.has(entry.id));
    default:
      return true;
  }
}

/** Longest custom menu-line name. */
export const ZAICODE_LAYOUT_LABEL_MAX = 40;

function cleanLabel(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, ZAICODE_LAYOUT_LABEL_MAX) : "";
}

/** The presentation fields a tool may carry, junk and no-op values dropped. */
function presentationOf(
  raw: Record<string, unknown>,
  id: string,
): Pick<ZaicodeLayoutEntry<string>, "label" | "when" | "show" | "pinned"> {
  const label = cleanLabel(raw.label);
  let when = normalizeZaicodeLayoutWhen(raw.when);
  // A condition the tool can never meet would hide it for good.
  if (when === "relevant" && !ZAICODE_LAYOUT_RELEVANT_IDS.has(id)) when = "always";
  const show =
    ZAICODE_LAYOUT_SHOWS.includes(raw.show as ZaicodeLayoutShow) &&
    !ZAICODE_LAYOUT_FIXED_FACE_IDS.has(id)
      ? (raw.show as ZaicodeLayoutShow)
      : undefined;
  return {
    ...(label ? { label } : {}),
    ...(when !== "always" ? { when } : {}),
    ...(show ? { show } : {}),
    ...(raw.pinned === true ? { pinned: true as const } : {}),
  };
}

function readEntries<T extends string>(
  raw: unknown,
  defs: readonly ZaicodeLayoutItemDef<T>[],
  withGroups: boolean,
): ZaicodeLayoutList<T> {
  const known = new Map(defs.map((def) => [def.id as string, def]));
  const out: ZaicodeLayoutList<T> = [];
  const seen = new Set<string>();
  let groups = 0;
  for (const value of Array.isArray(raw) ? raw : []) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const id = entry.id;
    if (typeof id !== "string" || seen.has(id)) continue;
    if (withGroups && /^group:[A-Za-z0-9_-]{1,32}$/.test(id)) {
      if (groups >= ZAICODE_LAYOUT_GROUPS_MAX) continue;
      groups += 1;
      seen.add(id);
      const inline = entry.mode === "inline";
      const icon = ZAICODE_LAYOUT_GROUP_ICONS.find((slot) => slot === entry.icon);
      out.push({
        id: id as ZaicodeLayoutGroupRef,
        visible: entry.visible !== false,
        ...presentationOf(entry, id),
        ...(inline ? { mode: "inline" as const } : {}),
        ...(inline && entry.open === true ? { open: true as const } : {}),
        ...(icon ? { icon } : {}),
      });
      continue;
    }
    if (!known.has(id)) continue;
    seen.add(id);
    const group =
      withGroups && typeof entry.group === "string" && !ZAICODE_LAYOUT_UNGROUPED_IDS.has(id)
        ? entry.group
        : "";
    out.push({
      id: id as T,
      visible: typeof entry.visible === "boolean" ? entry.visible : known.get(id)!.visible,
      ...presentationOf(entry, id),
      ...(group ? { group } : {}),
    });
  }
  // A group that is gone gives its tools back to the bar.
  const present = new Set(
    out.filter((entry) => isZaicodeLayoutGroupRef(entry.id)).map((entry) => entry.id as string),
  );
  const anchored = out.map((entry) => {
    if (!entry.group || present.has(zaicodeLayoutGroupRef(entry.group))) return entry;
    const { group: _lost, ...rest } = entry;
    return rest;
  });
  defs.forEach((def, index) => {
    if (seen.has(def.id)) return;
    seen.add(def.id);
    const before = index > 0 ? anchored.findIndex((entry) => entry.id === defs[index - 1]!.id) : -1;
    // A new first definition goes first (not last): SAIHOME tops an older stored menu.
    anchored.splice(before >= 0 ? before + 1 : index === 0 ? 0 : anchored.length, 0, {
      id: def.id,
      visible: def.visible,
    });
  });
  return anchored;
}

/**
 * Stored list -> complete list: known ids in stored order; a new id lands
 * right after the entry that precedes it in the definitions (so a new menu
 * line appears where it belongs, not at the bottom), with its default.
 * Groups are dropped: this is the plain list of tools.
 */
export function normalizeZaicodeLayoutList<T extends string>(
  raw: unknown,
  defs: readonly ZaicodeLayoutItemDef<T>[],
): ZaicodeLayoutEntry<T>[] {
  return readEntries(raw, defs, false) as ZaicodeLayoutEntry<T>[];
}

/** The same, keeping the operator's groups. */
export function normalizeZaicodeLayoutBar<T extends string>(
  raw: unknown,
  defs: readonly ZaicodeLayoutItemDef<T>[],
): ZaicodeLayoutList<T> {
  return readEntries(raw, defs, true);
}

/** Moves entry `id` one step up (-1) or down (+1). */
export function moveZaicodeLayoutEntry<T extends string>(
  list: readonly ZaicodeLayoutEntry<T>[],
  id: T,
  direction: -1 | 1,
): ZaicodeLayoutEntry<T>[] {
  const index = list.findIndex((entry) => entry.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= list.length) return [...list];
  const next = [...list];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** Moves entry `id` to position `to` (drag and drop). */
export function placeZaicodeLayoutEntry<T extends string>(
  list: readonly ZaicodeLayoutEntry<T>[],
  id: T,
  to: number,
): ZaicodeLayoutEntry<T>[] {
  const index = list.findIndex((entry) => entry.id === id);
  if (index < 0) return [...list];
  const next = [...list];
  const [entry] = next.splice(index, 1);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, entry!);
  return next;
}

/**
 * Moves `id` past its nearest neighbour in the same place (the bar, or the
 * same group). On the bar itself only ticked neighbours count: a "move left"
 * beside three hidden buttons would look like nothing happened. The editor,
 * which shows every entry, steps over each one (`hidden`).
 */
export function shiftZaicodeLayoutEntry<T extends string>(
  list: readonly ZaicodeLayoutEntry<T>[],
  id: T,
  direction: -1 | 1,
  { hidden = false }: { hidden?: boolean } = {},
): ZaicodeLayoutEntry<T>[] {
  const index = list.findIndex((entry) => entry.id === id);
  if (index < 0) return [...list];
  const group = list[index]!.group;
  for (let at = index + direction; at >= 0 && at < list.length; at += direction) {
    const other = list[at]!;
    if ((hidden || other.visible) && other.group === group)
      return placeZaicodeLayoutEntry(list, id, at);
  }
  return [...list];
}

/** The editor's rows: the bar's entries in order, each group followed by its tools. */
export function zaicodeLayoutEditorRows<T extends string>(
  list: ZaicodeLayoutList<T>,
): { entry: ZaicodeLayoutEntry<T | ZaicodeLayoutGroupRef>; depth: 0 | 1 }[] {
  return list.flatMap((entry) => {
    if (entry.group) return [];
    if (!isZaicodeLayoutGroupRef(entry.id)) return [{ entry, depth: 0 as const }];
    const groupId = zaicodeLayoutGroupId(entry.id);
    const tools = list
      .filter((item) => item.group === groupId)
      .map((item) => ({ entry: item, depth: 1 as const }));
    return [{ entry, depth: 0 as const }, ...tools];
  });
}

/**
 * Drag and drop in the editor: `id` dropped on the row of `overId`. On a group
 * a tool goes inside; on a tool it takes that tool's place, group included. A
 * group only ever moves along the bar.
 */
export function dropZaicodeLayoutEntry<T extends string>(
  list: ZaicodeLayoutList<T>,
  id: T | ZaicodeLayoutGroupRef,
  overId: T | ZaicodeLayoutGroupRef,
): ZaicodeLayoutList<T> {
  if (id === overId) return [...list];
  const over = list.find((entry) => entry.id === overId);
  if (!over) return [...list];
  if (isZaicodeLayoutGroupRef(id)) {
    const anchor = over.group ? zaicodeLayoutGroupRef(over.group) : over.id;
    return anchor === id
      ? [...list]
      : placeZaicodeLayoutEntry(
          list,
          id,
          list.findIndex((entry) => entry.id === anchor),
        );
  }
  if (isZaicodeLayoutGroupRef(overId))
    return moveZaicodeLayoutEntryToGroup(list, id, zaicodeLayoutGroupId(overId));
  if (ZAICODE_LAYOUT_UNGROUPED_IDS.has(id) && over.group) return [...list];
  // Read from the list as it was: leaving a group moves the tool, and with it every index.
  const from = list.findIndex((entry) => entry.id === id);
  const to = list.findIndex((entry) => entry.id === overId);
  const moved = moveZaicodeLayoutEntryToGroup(list, id, over.group);
  const at = moved.filter((entry) => entry.id !== id).findIndex((entry) => entry.id === overId);
  return placeZaicodeLayoutEntry(moved, id, from < to ? at + 1 : at);
}

/** Replaces one entry's fields; a field set to undefined is removed. */
export function patchZaicodeLayoutEntry<T extends string>(
  list: readonly ZaicodeLayoutEntry<T>[],
  id: T,
  patch: Partial<Record<Exclude<keyof ZaicodeLayoutEntry<T>, "id">, unknown>>,
): ZaicodeLayoutEntry<T>[] {
  return list.map((entry) => {
    if (entry.id !== id) return entry;
    const next = { ...entry, ...patch } as Record<string, unknown>;
    for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
    return next as unknown as ZaicodeLayoutEntry<T>;
  });
}

/** Keeps a tool on the bar: out of its group, always there, last to leave for the ⋯ panel. */
export function pinZaicodeLayoutEntry<T extends string>(
  list: readonly ZaicodeLayoutEntry<T>[],
  id: T,
  pinned: boolean,
): ZaicodeLayoutEntry<T>[] {
  if (!pinned) return patchZaicodeLayoutEntry(list, id, { pinned: undefined });
  return patchZaicodeLayoutEntry(moveZaicodeLayoutEntryToGroup(list, id, undefined), id, {
    pinned: true,
    visible: true,
    when: undefined,
  });
}

/**
 * Puts a tool into `groupId` (after the tools already there) or, with
 * undefined, back on the bar right after the group it leaves. Groups never go
 * into groups: one click must be enough to see what a group holds.
 */
export function moveZaicodeLayoutEntryToGroup<T extends string>(
  list: readonly ZaicodeLayoutEntry<T>[],
  id: T,
  groupId: string | undefined,
): ZaicodeLayoutEntry<T>[] {
  const entry = list.find((item) => item.id === id);
  if (
    !entry ||
    isZaicodeLayoutGroupRef(id) ||
    entry.group === groupId ||
    ZAICODE_LAYOUT_UNGROUPED_IDS.has(id)
  )
    return [...list];
  const ref = zaicodeLayoutGroupRef(groupId ?? entry.group!);
  const rest = list.filter((item) => item.id !== id);
  const at = rest.findIndex((item) => (item.id as string) === ref);
  if (groupId !== undefined && at < 0) return [...list];
  let after = at;
  if (groupId !== undefined) {
    rest.forEach((item, index) => {
      if (item.group === groupId) after = Math.max(after, index);
    });
  }
  const { group: _left, pinned, ...plain } = entry;
  const moved = (
    groupId === undefined
      ? { ...plain, ...(pinned ? { pinned } : {}) }
      : // A pinned tool that goes into a group is no longer pinned; a hidden one is shown: it was put there on purpose.
        { ...plain, visible: true, group: groupId }
  ) as ZaicodeLayoutEntry<T>;
  rest.splice(after + 1, 0, moved);
  return rest;
}

/** The first free `g<n>`. */
function freeGroupId(list: readonly ZaicodeLayoutEntry<string>[]): string {
  const used = new Set(list.map((entry) => entry.id));
  for (let n = 1; ; n += 1) if (!used.has(zaicodeLayoutGroupRef(`g${n}`))) return `g${n}`;
}

/**
 * Makes a group where `around` stands and puts that tool into it. `kind` is a
 * built-in group (its name follows the language) or a name the operator typed.
 * Null when the bar already has that built-in group or holds the most it can.
 */
export function createZaicodeLayoutGroup<T extends string>(
  list: ZaicodeLayoutList<T>,
  kind: { builtin: ZaicodeLayoutBuiltinGroupId } | { label: string },
  around?: T,
): { list: ZaicodeLayoutList<T>; groupId: string } | null {
  const groups = list.filter((entry) => isZaicodeLayoutGroupRef(entry.id));
  if (groups.length >= ZAICODE_LAYOUT_GROUPS_MAX) return null;
  const groupId = "builtin" in kind ? kind.builtin : freeGroupId(list);
  const ref = zaicodeLayoutGroupRef(groupId);
  if (groups.some((entry) => entry.id === ref)) return null;
  const label = "label" in kind ? cleanLabel(kind.label) : "";
  const entry: ZaicodeLayoutEntry<ZaicodeLayoutGroupRef> = {
    id: ref,
    visible: true,
    ...(label ? { label } : {}),
  };
  const member = around === undefined ? undefined : list.find((item) => item.id === around);
  // The new group stands where the tool stood; a tool inside another group gets its group beside that one.
  const anchor = member?.group ? zaicodeLayoutGroupRef(member.group) : around;
  const at = anchor === undefined ? list.length : list.findIndex((item) => item.id === anchor);
  const next: ZaicodeLayoutList<T> = [...list];
  next.splice(at < 0 ? next.length : at, 0, entry);
  return {
    groupId,
    list: around === undefined ? next : moveZaicodeLayoutEntryToGroup(next, around, groupId),
  };
}

/** Removes a group; its tools return to the bar where the group stood, as they were. */
export function deleteZaicodeLayoutGroup<T extends string>(
  list: ZaicodeLayoutList<T>,
  groupId: string,
): ZaicodeLayoutList<T> {
  const ref = zaicodeLayoutGroupRef(groupId);
  const at = list.findIndex((entry) => entry.id === ref);
  if (at < 0) return [...list];
  const freed = list
    .filter((entry) => entry.group === groupId)
    .map(({ group: _gone, ...entry }) => entry as ZaicodeLayoutEntry<T | ZaicodeLayoutGroupRef>);
  return list.flatMap((entry) =>
    entry.id === ref ? freed : entry.group === groupId ? [] : [entry],
  );
}

/** One entry back to what the build ships: its place in the list stays. */
export function resetZaicodeLayoutEntry<T extends string>(
  list: ZaicodeLayoutList<T>,
  id: T,
  defs: readonly ZaicodeLayoutItemDef<T>[],
): ZaicodeLayoutList<T> {
  const def = defs.find((item) => item.id === id);
  if (!def) return [...list];
  return moveZaicodeLayoutEntryToGroup(list, id, undefined).map((entry) =>
    entry.id === id ? { id, visible: def.visible } : entry,
  );
}

export type ZaicodeLayoutRow<T extends string> =
  | { kind: "tool"; entry: ZaicodeLayoutEntry<T> }
  | {
      kind: "group";
      entry: ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>;
      groupId: string;
      tools: ZaicodeLayoutEntry<T>[];
    };

/**
 * What the bar draws now, in order. A tool inside a group is there whenever it
 * is ticked: its "when" is about the bar, and a menu that changes its lines
 * from minute to minute cannot be learned. A group with nothing to show is
 * left out.
 */
export function zaicodeLayoutRows<T extends string>(
  list: ZaicodeLayoutList<T>,
  context: Parameters<typeof isZaicodeLayoutEntryShown>[1],
): ZaicodeLayoutRow<T>[] {
  const rows: ZaicodeLayoutRow<T>[] = [];
  for (const entry of list) {
    if (entry.group || !isZaicodeLayoutEntryShown(entry, context)) continue;
    if (!isZaicodeLayoutGroupRef(entry.id)) {
      rows.push({ kind: "tool", entry: entry as ZaicodeLayoutEntry<T> });
      continue;
    }
    const groupId = zaicodeLayoutGroupId(entry.id);
    const tools = list.filter(
      (item) => item.group === groupId && item.visible,
    ) as ZaicodeLayoutEntry<T>[];
    if (tools.length > 0) {
      rows.push({
        kind: "group",
        entry: entry as ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>,
        groupId,
        tools,
      });
    }
  }
  return rows;
}

/** The unticked entries, groups included: what the "Hidden" line of a bar's menu brings back. */
export function hiddenZaicodeLayoutEntries<T extends string>(
  list: ZaicodeLayoutList<T>,
): ZaicodeLayoutList<T> {
  return list.filter((entry) => !entry.visible);
}
