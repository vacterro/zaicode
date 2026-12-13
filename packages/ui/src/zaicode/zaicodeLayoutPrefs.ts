import { create } from "zustand";
import {
  ZAICODE_FOOTER_TOOLS,
  ZAICODE_HEADER_TOOLS,
  ZAICODE_LAYOUT_BUILTIN_GROUPS,
  ZAICODE_NAV_ITEMS,
  ZAICODE_TITLE_TOOLS,
  type ZaicodeFooterToolId,
  type ZaicodeHeaderToolId,
  type ZaicodeLayoutBarId,
  type ZaicodeLayoutItemDef,
  type ZaicodeNavItemId,
  type ZaicodeTitleToolId,
} from "./zaicodeLayoutDefs.js";
import {
  isZaicodeBuiltinGroup,
  normalizeZaicodeLayoutBar,
  zaicodeLayoutGroupId,
  type ZaicodeLayoutEntry,
  type ZaicodeLayoutGroupRef,
  type ZaicodeLayoutList,
} from "./zaicodeLayoutModel.js";
import type { ZaicodeIconSlot } from "./zaicodeIconSlots.js";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";

/**
 * Which buttons sit in the sidebar header and footer, which widgets the title
 * bar carries and which lines the sidebar menu block shows, in the operator's
 * order and groups. Every list is edited in place (right-click the bar or one
 * button) or in Settings -> Layout & home. Unknown ids from an older build are
 * dropped; ids added by a newer build append with their defaults, so an
 * upgrade never loses a button nor hides the order.
 */

export * from "./zaicodeLayoutDefs.js";
export * from "./zaicodeLayoutModel.js";

/** full: avatar and name. avatar: the avatar alone, the freed width goes to the footer buttons. */
export type ZaicodeFooterProfile = "full" | "avatar";

export interface ZaicodeLayoutPrefs {
  headerTools: ZaicodeLayoutList<ZaicodeHeaderToolId>;
  navItems: ZaicodeLayoutList<ZaicodeNavItemId>;
  footerTools: ZaicodeLayoutList<ZaicodeFooterToolId>;
  titleTools: ZaicodeLayoutList<ZaicodeTitleToolId>;
  footerProfile: ZaicodeFooterProfile;
}

const STORAGE_KEY = "zaicode-layout-v1";

/** Which stored list a bar owns and which tools it can hold. */
export const ZAICODE_LAYOUT_BARS = {
  header: { key: "headerTools", defs: ZAICODE_HEADER_TOOLS },
  nav: { key: "navItems", defs: ZAICODE_NAV_ITEMS },
  footer: { key: "footerTools", defs: ZAICODE_FOOTER_TOOLS },
  title: { key: "titleTools", defs: ZAICODE_TITLE_TOOLS },
} as const satisfies Readonly<
  Record<ZaicodeLayoutBarId, { key: keyof ZaicodeLayoutPrefs; defs: readonly ZaicodeLayoutItemDef<string>[] }>
>;

/** A stored (older, newer or hand-edited) layout -> the complete one this build draws. */
export function normalizeZaicodeLayoutPrefs(value: unknown): ZaicodeLayoutPrefs {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<Record<keyof ZaicodeLayoutPrefs, unknown>>;
  return {
    headerTools: normalizeZaicodeLayoutBar(raw.headerTools, ZAICODE_HEADER_TOOLS),
    navItems: normalizeZaicodeLayoutBar(raw.navItems, ZAICODE_NAV_ITEMS),
    footerTools: normalizeZaicodeLayoutBar(raw.footerTools, ZAICODE_FOOTER_TOOLS),
    titleTools: normalizeZaicodeLayoutBar(raw.titleTools, ZAICODE_TITLE_TOOLS),
    footerProfile: raw.footerProfile === "avatar" ? "avatar" : "full",
  };
}

function load(): ZaicodeLayoutPrefs {
  try {
    return normalizeZaicodeLayoutPrefs(JSON.parse(readZaicodeSetting(STORAGE_KEY) ?? "null"));
  } catch {
    return normalizeZaicodeLayoutPrefs(null);
  }
}

/** Layout edits that can be taken back, newest last. This window only: it is a safety net, not a history. */
const UNDO_MAX = 30;

interface ZaicodeLayoutState extends ZaicodeLayoutPrefs {
  undoStack: readonly ZaicodeLayoutPrefs[];
  setHeaderTools: (list: ZaicodeLayoutList<ZaicodeHeaderToolId>) => void;
  setNavItems: (list: ZaicodeLayoutList<ZaicodeNavItemId>) => void;
  setFooterTools: (list: ZaicodeLayoutList<ZaicodeFooterToolId>) => void;
  setTitleTools: (list: ZaicodeLayoutList<ZaicodeTitleToolId>) => void;
  /** The same for a bar known only by its id (the shared menus and editors). */
  setBar: (bar: ZaicodeLayoutBarId, list: ZaicodeLayoutList<string>) => void;
  /** Folds or unfolds an inline group. Not an edit of the layout, so Undo does not step over it. */
  setGroupOpen: (bar: ZaicodeLayoutBarId, ref: ZaicodeLayoutGroupRef, open: boolean) => void;
  resetHeaderTools: () => void;
  resetNavItems: () => void;
  setFooterProfile: (mode: ZaicodeFooterProfile) => void;
  resetFooter: () => void;
  resetBar: (bar: ZaicodeLayoutBarId) => void;
  undo: () => void;
}

export const useZaicodeLayout = create<ZaicodeLayoutState>((set, get) => {
  const current = (): ZaicodeLayoutPrefs => {
    const { headerTools, navItems, footerTools, titleTools, footerProfile } = get();
    return { headerTools, navItems, footerTools, titleTools, footerProfile };
  };
  const write = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(current()));
    } catch {
      // this session only
    }
  };
  const persist = (patch: Partial<ZaicodeLayoutPrefs>) => {
    const before = current();
    set({
      ...normalizeZaicodeLayoutPrefs({ ...before, ...patch }),
      undoStack: [...get().undoStack, before].slice(-UNDO_MAX),
    });
    write();
  };
  return {
    ...load(),
    undoStack: [],
    setHeaderTools: (headerTools) => persist({ headerTools }),
    setNavItems: (navItems) => persist({ navItems }),
    setFooterTools: (footerTools) => persist({ footerTools }),
    setTitleTools: (titleTools) => persist({ titleTools }),
    setBar: (bar, list) => persist({ [ZAICODE_LAYOUT_BARS[bar].key]: list } as Partial<ZaicodeLayoutPrefs>),
    setGroupOpen: (bar, ref, open) => {
      const { key } = ZAICODE_LAYOUT_BARS[bar];
      const list = (get()[key] as ZaicodeLayoutList<string>).map((entry) => {
        if (entry.id !== ref) return entry;
        const { open: _was, ...rest } = entry;
        return open ? { ...rest, open: true as const } : rest;
      });
      set({ [key]: list } as Partial<ZaicodeLayoutState>);
      write();
    },
    resetHeaderTools: () => get().resetBar("header"),
    resetNavItems: () => get().resetBar("nav"),
    setFooterProfile: (footerProfile) => persist({ footerProfile }),
    resetFooter: () => get().resetBar("footer"),
    resetBar: (bar) =>
      persist({
        [ZAICODE_LAYOUT_BARS[bar].key]: null,
        ...(bar === "footer" ? { footerProfile: "full" as const } : {}),
      } as Partial<ZaicodeLayoutPrefs>),
    undo: () => {
      const stack = get().undoStack;
      const last = stack.at(-1);
      if (!last) return;
      set({ ...last, undoStack: stack.slice(0, -1) });
      write();
    },
  };
});

/** A menu line's name: the operator's own, else `fallback` (the built-in / translated one). */
export function useZaicodeNavLabel(id: ZaicodeNavItemId, fallback: string): string {
  return (
    useZaicodeLayout((state) => state.navItems.find((item) => item.id === id)?.label) || fallback
  );
}

type Fmt = (id: string, values?: Record<string, string | number>) => string;

/** Localized built-in label for a layout def (the operator's own name still wins in the editor). */
export function zaicodeLayoutDefLabel(def: ZaicodeLayoutItemDef<string>, fmt: Fmt): string {
  return fmt(def.labelId);
}

/** Localized hint for a layout def. */
export function zaicodeLayoutDefHint(def: ZaicodeLayoutItemDef<string>, fmt: Fmt): string {
  return fmt(def.hintId);
}

/** What a group is called: the operator's own name, a built-in group's translated one, else "Group". */
export function zaicodeLayoutGroupLabel(
  entry: Pick<ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>, "id" | "label">,
  fmt: Fmt,
): string {
  if (entry.label) return entry.label;
  const groupId = zaicodeLayoutGroupId(entry.id);
  return fmt(isZaicodeBuiltinGroup(groupId) ? ZAICODE_LAYOUT_BUILTIN_GROUPS[groupId].labelId : "zaicode.layout.group.unnamed");
}

/** The icon a group is drawn with: the operator's choice, else a built-in group's own. */
export function zaicodeLayoutGroupIcon(
  entry: Pick<ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>, "id" | "icon">,
): ZaicodeIconSlot {
  if (entry.icon) return entry.icon;
  const groupId = zaicodeLayoutGroupId(entry.id);
  return isZaicodeBuiltinGroup(groupId) ? ZAICODE_LAYOUT_BUILTIN_GROUPS[groupId].icon : "group.workspace";
}

/** Live preset apply (T-208): take the stored layout without reloading the window. */
export function reloadZaicodeLayoutPrefs(): void {
  useZaicodeLayout.setState({ ...load(), undoStack: [] });
}
