import { create } from "zustand";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";

/** What the sidebar engine bar shows: the operator's subscriptions, when they want them there. */
export interface ZaicodeEngineBarPrefs {
  /**
   * The subscription tiles row ("subscriptions as models"). Off until the operator
   * turns it on (T-847): Settings -> Subscriptions as models.
   */
  showSubs: boolean;
}

/**
 * T-847: `showSubs` used to default to on, and every later write stored that default
 * as if it were chosen. Only a value written by this version (marked) is a choice.
 */
const ZAICODE_SUBS_CHOICE_MARK = 2;

export function normalizeZaicodeEngineBarPrefs(raw: unknown): ZaicodeEngineBarPrefs {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return { showSubs: record.showSubs === true && record.subsChoice === ZAICODE_SUBS_CHOICE_MARK };
}

/** A model without its route prefix ("ag/claude-opus" -> "claude-opus"). */
export function zaicodeEngineBarLabel(modelId: string): string {
  const slash = modelId.lastIndexOf("/");
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
}

const STORAGE_KEY = "zaicode-engine-bar-v1";

interface ZaicodeEngineBarStore extends ZaicodeEngineBarPrefs {
  update: (patch: Partial<ZaicodeEngineBarPrefs>) => void;
}

export const useZaicodeEngineBarPrefs = create<ZaicodeEngineBarStore>((set, get) => {
  let initial: ZaicodeEngineBarPrefs;
  try {
    initial = normalizeZaicodeEngineBarPrefs(JSON.parse(readZaicodeSetting(STORAGE_KEY) ?? "null"));
  } catch {
    initial = normalizeZaicodeEngineBarPrefs(null);
  }
  return {
    ...initial,
    update: (patch) => {
      const stored = { showSubs: get().showSubs, ...patch, subsChoice: ZAICODE_SUBS_CHOICE_MARK };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
      } catch {
        // this window only
      }
      set(normalizeZaicodeEngineBarPrefs(stored));
    },
  };
});
