import { useMemo } from "react";
import { create } from "zustand";
import {
  normalizeZaicodeComposerPrefs,
  reloadZaicodeComposerPrefs,
  useZaicodeComposerPrefs,
} from "./zaicodeComposerPrefs.js";
import {
  ZAICODE_INTERFACE_AREAS,
  ZAICODE_INTERFACE_AREA_IDS,
  ZAICODE_INTERFACE_FIELDS,
  ZAICODE_INTERFACE_LEVEL_KEY,
  ZAICODE_INTERFACE_LEVEL_PATCHES,
  captureZaicodeInterfaceFields,
  mergeZaicodeInterfaceFields,
  normalizeZaicodeInterfaceLevelState,
  parseZaicodeInterfaceFields,
  type ZaicodeInterfaceArea,
  type ZaicodeInterfaceFields,
  type ZaicodeInterfaceLevel,
  type ZaicodeInterfaceLevelState,
  type ZaicodeInterfacePatch,
} from "./zaicodeInterfaceLevels.js";
import {
  normalizeZaicodeLayoutPrefs,
  reloadZaicodeLayoutPrefs,
  useZaicodeLayout,
} from "./zaicodeLayoutPrefs.js";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";
import {
  normalizeZaicodeSidebarPrefs,
  reloadZaicodeSidebarPrefs,
  useZaicodeSidebarPrefs,
} from "./zaicodeSidebarPrefs.js";
import {
  normalizeZaicodeUiPrefs,
  reloadZaicodeUiPrefs,
  useZaicodeUiPrefs,
} from "./zaicodeUiPrefs.js";

/**
 * T-802: puts an interface level in front of the open window. Only the fields
 * the level names are written into the stored preferences, then their stores
 * read them again: no reload, no session, queue or runtime is touched, and the
 * replaced fields are kept for one step back.
 */

const RELOAD: Readonly<Record<ZaicodeInterfaceArea, () => void>> = {
  bars: reloadZaicodeLayoutPrefs,
  sidebar: reloadZaicodeSidebarPrefs,
  composer: reloadZaicodeComposerPrefs,
  panels: reloadZaicodeUiPrefs,
};

function load(): ZaicodeInterfaceLevelState {
  return normalizeZaicodeInterfaceLevelState(
    parseZaicodeInterfaceFields(readZaicodeSetting(ZAICODE_INTERFACE_LEVEL_KEY)),
  );
}

function stored(area: ZaicodeInterfaceArea): Record<string, unknown> {
  return parseZaicodeInterfaceFields(readZaicodeSetting(ZAICODE_INTERFACE_AREAS[area]));
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage disabled: the stores have nothing to read back, so nothing changes.
  }
}

function put(fields: Partial<ZaicodeInterfacePatch>): void {
  for (const area of ZAICODE_INTERFACE_AREA_IDS) {
    const patch = fields[area];
    if (!patch) continue;
    write(ZAICODE_INTERFACE_AREAS[area], mergeZaicodeInterfaceFields(stored(area), patch));
    RELOAD[area]();
  }
}

function capture(): ZaicodeInterfacePatch {
  return Object.fromEntries(
    ZAICODE_INTERFACE_AREA_IDS.map((area) => [
      area,
      captureZaicodeInterfaceFields(area, stored(area)),
    ]),
  ) as ZaicodeInterfacePatch;
}

interface ZaicodeInterfaceLevelStore extends ZaicodeInterfaceLevelState {
  apply: (level: ZaicodeInterfaceLevel) => void;
  /** Back to what the last choice replaced; a second click returns again. */
  restore: () => void;
  /** One area (or all of them) back to the chosen level. */
  resetArea: (area: ZaicodeInterfaceArea) => void;
}

export const useZaicodeInterfaceLevelState = create<ZaicodeInterfaceLevelStore>((set, get) => {
  const keep = (state: ZaicodeInterfaceLevelState) => {
    write(ZAICODE_INTERFACE_LEVEL_KEY, state);
    set(state);
  };
  return {
    ...load(),
    apply: (level) => {
      const previous = { level: get().level, fields: capture() };
      put(ZAICODE_INTERFACE_LEVEL_PATCHES[level]);
      keep({ level, previous });
    },
    restore: () => {
      const { level, previous } = get();
      if (!previous) return;
      const replaced = { level, fields: capture() };
      put(previous.fields);
      keep({ level: previous.level, previous: replaced });
    },
    resetArea: (area) => {
      const { level } = get();
      if (!level) return;
      const previous = { level, fields: capture() };
      put({ [area]: ZAICODE_INTERFACE_LEVEL_PATCHES[level][area] });
      keep({ level, previous });
    },
  };
});

const NORMALIZE: Readonly<Record<ZaicodeInterfaceArea, (value: unknown) => object>> = {
  bars: normalizeZaicodeLayoutPrefs,
  sidebar: normalizeZaicodeSidebarPrefs,
  composer: normalizeZaicodeComposerPrefs,
  panels: normalizeZaicodeUiPrefs,
};

/** The level fields of one area in a comparable form. Whether a group is unfolded right now is not an edit. */
export function zaicodeInterfaceAreaPrint(
  area: ZaicodeInterfaceArea,
  values: ZaicodeInterfaceFields,
): string {
  const normal = NORMALIZE[area](values) as Record<string, unknown>;
  return JSON.stringify(
    ZAICODE_INTERFACE_FIELDS[area].map((field) => normal[field]),
    (key, value: unknown) => (key === "open" ? undefined : value),
  );
}

/** The areas that no longer look the way `level` sets them. */
export function zaicodeInterfaceEditedAreas(
  level: ZaicodeInterfaceLevel | null,
  current: Readonly<Record<ZaicodeInterfaceArea, ZaicodeInterfaceFields>>,
): ZaicodeInterfaceArea[] {
  if (!level) return [];
  return ZAICODE_INTERFACE_AREA_IDS.filter(
    (area) =>
      zaicodeInterfaceAreaPrint(area, current[area]) !==
      zaicodeInterfaceAreaPrint(area, ZAICODE_INTERFACE_LEVEL_PATCHES[level][area]),
  );
}

/** What Settings shows: the chosen level, the areas edited since, and whether there is a step back. */
export function useZaicodeInterfaceLevel() {
  const state = useZaicodeInterfaceLevelState();
  const bars = useZaicodeLayout();
  const sidebar = useZaicodeSidebarPrefs();
  const composer = useZaicodeComposerPrefs();
  const panels = useZaicodeUiPrefs();
  const edited = useMemo(
    () =>
      zaicodeInterfaceEditedAreas(state.level, {
        bars: bars as unknown as ZaicodeInterfaceFields,
        sidebar: sidebar as unknown as ZaicodeInterfaceFields,
        composer: composer as unknown as ZaicodeInterfaceFields,
        panels: panels as unknown as ZaicodeInterfaceFields,
      }),
    [bars, composer, panels, sidebar, state.level],
  );
  return { ...state, edited };
}
