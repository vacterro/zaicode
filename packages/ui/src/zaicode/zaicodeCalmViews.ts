import {
  ZAICODE_INTERFACE_AREAS,
  ZAICODE_INTERFACE_LEVEL_KEY,
  normalizeZaicodeInterfaceLevelState,
  parseZaicodeInterfaceFields,
} from "./zaicodeInterfaceLevels.js";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";

/**
 * T-51: two rows of always-drawn controls became one button each, in every
 * installation that still showed the old default: the transcript's checkboxes
 * ("Filter n/4") and the project list's tools ("View"). Once per installation,
 * so the row an operator brings back in Settings stays; an installation with an
 * interface level (Advanced, Expert) asked for its rows and keeps them.
 */
const FOLDED_ROWS: Readonly<Record<string, { field: string; row: string; folded: string }>> = {
  [ZAICODE_INTERFACE_AREAS.sidebar]: { field: "projectToolsView", row: "row", folded: "menu" },
  [ZAICODE_INTERFACE_AREAS.panels]: { field: "transcriptFilterView", row: "auto", folded: "menu" },
};

export const zaicodeCalmViewMarker = (storageKey: string): string => `${storageKey}:calm-rows`;

/** The stored family as its store reads it: with its row folded, the first time this build sees it. */
export function readZaicodeCalmFields(storageKey: string): unknown {
  const raw = readZaicodeSetting(storageKey);
  const stored: unknown = JSON.parse(raw ?? "null");
  const rule = FOLDED_ROWS[storageKey];
  if (!rule || typeof localStorage === "undefined") return stored;
  const marker = zaicodeCalmViewMarker(storageKey);
  try {
    if (localStorage.getItem(marker) === "1") return stored;
    localStorage.setItem(marker, "1");
    const { level } = normalizeZaicodeInterfaceLevelState(
      parseZaicodeInterfaceFields(readZaicodeSetting(ZAICODE_INTERFACE_LEVEL_KEY)),
    );
    const fields = parseZaicodeInterfaceFields(raw);
    if (level !== null || (fields[rule.field] ?? rule.row) !== rule.row) return stored;
    const next = { ...fields, [rule.field]: rule.folded };
    localStorage.setItem(storageKey, JSON.stringify(next));
    return next;
  } catch {
    // Storage refused the write: a fold that cannot be remembered is not made.
    return stored;
  }
}
