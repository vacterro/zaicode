import { create } from "zustand";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";

/**
 * The message box (SRC-038): most of the work happens there, so every part
 * of it can be hidden, and one button folds the SAIPEN strip into a single
 * row of small square buttons with icons ("compact"). Renderer-local.
 */
export interface ZaicodeComposerPrefs {
  /** One row of square icon buttons instead of the full strip. */
  compact: boolean;
  /** Full strip parts. */
  showSlot: boolean;
  showModes: boolean;
  showPhase: boolean;
  showBoard: boolean;
  showNext: boolean;
  showThen: boolean;
  showLast: boolean;
  showBlocker: boolean;
  showEngineRoute: boolean;
  /** The two composer Director buttons (supervision toggle + one-shot audit). */
  showDirectorControls: boolean;
  /** Compact row parts. */
  compactModes: boolean;
  compactPhase: boolean;
  /** One NEXT line under the compact row. */
  compactNext: boolean;
  /** Smaller padding and gaps around the message box while compact. */
  compactShell: boolean;
  /** T-812: the context size as text ("236K/1M") beside the toolbar's context ring. */
  showContextSize: boolean;
  /** T-812: what the strip's ⋯ menu carries (the MODES and DIRECTOR switches above cover theirs). */
  menuSessionWork: boolean;
  menuAutoSwitches: boolean;
  menuStateLink: boolean;
  /** T-802: these three stand in the message box, or (off) as lines of the strip's ⋯ menu. Never gone. */
  showThinkingLevel: boolean;
  showModeSwitch: boolean;
  showSaipenOffer: boolean;
  /** T-828: the NIGHTHUNT button in the message box; off: the ⋯ menu's line only. */
  showNightHunt: boolean;
  /** T-826: a right click in the message box pastes; off (or with Shift): the usual menu. */
  rightClickPaste: boolean;
}

export const ZAICODE_COMPOSER_DEFAULT_PREFS: ZaicodeComposerPrefs = {
  compact: false,
  showSlot: true,
  showModes: true,
  showPhase: true,
  showBoard: true,
  showNext: true,
  showThen: true,
  showLast: true,
  showBlocker: true,
  showEngineRoute: true,
  showDirectorControls: true,
  compactModes: true,
  compactPhase: true,
  compactNext: false,
  compactShell: true,
  showContextSize: true,
  menuSessionWork: true,
  menuAutoSwitches: true,
  menuStateLink: true,
  showThinkingLevel: true,
  showModeSwitch: true,
  showSaipenOffer: true,
  showNightHunt: true,
  rightClickPaste: true,
};

/** What each switch is called in Settings and in the right-click panel, in strip order. */
export const ZAICODE_COMPOSER_PARTS: readonly { key: keyof ZaicodeComposerPrefs; label: string; hint: string; labelId: string; hintId: string; compact?: boolean; menu?: boolean }[] = [
  { key: "showSlot", label: "MAIN / SIDE badge", hint: "Which slot this session is", labelId: "zaicode.composerPart.showSlot.label", hintId: "zaicode.composerPart.showSlot.hint" },
  { key: "showPhase", label: "Phase chip", hint: "SCOUT · T-49, tinted by the board state", labelId: "zaicode.composerPart.showPhase.label", hintId: "zaicode.composerPart.showPhase.hint" },
  { key: "showBoard", label: "Board count", hint: "done / all tickets", labelId: "zaicode.composerPart.showBoard.label", hintId: "zaicode.composerPart.showBoard.hint" },
  { key: "showModes", label: "MODES row", hint: "WIKI, TRANSL, TEST, AUDIT, HUNT, CLEAN, CREW", labelId: "zaicode.composerPart.showModes.label", hintId: "zaicode.composerPart.showModes.hint" },
  { key: "showEngineRoute", label: "Engine route line", hint: "Where START goes when a subscription is picked on the sidebar", labelId: "zaicode.composerPart.showEngineRoute.label", hintId: "zaicode.composerPart.showEngineRoute.hint" },
  { key: "showBlocker", label: "BLOCKER line", hint: "Shown only when SAIPEN names one", labelId: "zaicode.composerPart.showBlocker.label", hintId: "zaicode.composerPart.showBlocker.hint" },
  { key: "showNext", label: "NEXT line", hint: "SAIPEN's next exact action", labelId: "zaicode.composerPart.showNext.label", hintId: "zaicode.composerPart.showNext.hint" },
  { key: "showThen", label: "THEN line", hint: "The ticket after this one", labelId: "zaicode.composerPart.showThen.label", hintId: "zaicode.composerPart.showThen.hint" },
  { key: "showLast", label: "LAST line", hint: "The last LOG event", labelId: "zaicode.composerPart.showLast.label", hintId: "zaicode.composerPart.showLast.hint" },
  { key: "showDirectorControls", label: "DIRECTOR buttons", hint: "DIRECTOR: supervision on/off here · AUDIT 1x: one-shot audit + repair (Ctrl+click: run now, click: queue after this turn)", labelId: "zaicode.composerPart.showDirectorControls.label", hintId: "zaicode.composerPart.showDirectorControls.hint" },
  { key: "compactModes", label: "Mode squares", hint: "Compact: the MODES as small squares", labelId: "zaicode.composerPart.compactModes.label", hintId: "zaicode.composerPart.compactModes.hint", compact: true },
  { key: "compactPhase", label: "Phase chip", hint: "Compact: the phase chip at the end of the row", labelId: "zaicode.composerPart.compactPhase.label", hintId: "zaicode.composerPart.compactPhase.hint", compact: true },
  { key: "compactNext", label: "NEXT line", hint: "Compact: one NEXT line under the row", labelId: "zaicode.composerPart.compactNext.label", hintId: "zaicode.composerPart.compactNext.hint", compact: true },
  { key: "compactShell", label: "Tight message box", hint: "Compact: less padding around the text and buttons", labelId: "zaicode.composerPart.compactShell.label", hintId: "zaicode.composerPart.compactShell.hint", compact: true },
  { key: "showContextSize", label: "Context size as text", hint: "Toolbar: 236K/1M beside the context ring; off: the ring only", labelId: "zaicode.composerPart.showContextSize.label", hintId: "zaicode.composerPart.showContextSize.hint", menu: true },
  { key: "menuSessionWork", label: "STEP / CLEAR", hint: "⋯ menu: one SAIPEN step and emptying this session", labelId: "zaicode.composerPart.menuSessionWork.label", hintId: "zaicode.composerPart.menuSessionWork.hint", menu: true },
  { key: "menuAutoSwitches", label: "Auto-Goal / Auto retry", hint: "⋯ menu: the two automation switches", labelId: "zaicode.composerPart.menuAutoSwitches.label", hintId: "zaicode.composerPart.menuAutoSwitches.hint", menu: true },
  { key: "menuStateLink", label: "STATE / BOARD / LOG link", hint: "⋯ menu: open this project's SAIPEN files", labelId: "zaicode.composerPart.menuStateLink.label", hintId: "zaicode.composerPart.menuStateLink.hint", menu: true },
  { key: "showThinkingLevel", label: "Thinking level in the message box", hint: "Off: it is a line of the ⋯ menu instead", labelId: "zaicode.composerPart.showThinkingLevel.label", hintId: "zaicode.composerPart.showThinkingLevel.hint", menu: true },
  { key: "showModeSwitch", label: "Permission and plan mode in the message box", hint: "Off: it is a line of the ⋯ menu instead; an active plan keeps its mark", labelId: "zaicode.composerPart.showModeSwitch.label", hintId: "zaicode.composerPart.showModeSwitch.hint", menu: true },
  { key: "showSaipenOffer", label: "INIT SAIPEN button", hint: "Off: in a project without SAIPEN the offer is a line of the ⋯ menu", labelId: "zaicode.composerPart.showSaipenOffer.label", hintId: "zaicode.composerPart.showSaipenOffer.hint", menu: true },
  { key: "showNightHunt", label: "NIGHTHUNT button", hint: "Off: it is a line of the ⋯ menu only", labelId: "zaicode.composerPart.showNightHunt.label", hintId: "zaicode.composerPart.showNightHunt.hint", menu: true },
  { key: "rightClickPaste", label: "Right click pastes", hint: "In the message box; selected text and Shift+right click still open the menu", labelId: "zaicode.composerPart.rightClickPaste.label", hintId: "zaicode.composerPart.rightClickPaste.hint", menu: true },
];

const STORAGE_KEY = "zaicode-composer-prefs-v1";

export function normalizeZaicodeComposerPrefs(raw: unknown): ZaicodeComposerPrefs {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof ZaicodeComposerPrefs, unknown>>;
  const next = { ...ZAICODE_COMPOSER_DEFAULT_PREFS };
  for (const key of Object.keys(next) as (keyof ZaicodeComposerPrefs)[]) {
    if (typeof r[key] === "boolean") next[key] = r[key] as boolean;
  }
  return next;
}

function load(): ZaicodeComposerPrefs {
  try {
    return normalizeZaicodeComposerPrefs(JSON.parse(readZaicodeSetting(STORAGE_KEY) ?? "null"));
  } catch {
    return normalizeZaicodeComposerPrefs(null);
  }
}

interface ZaicodeComposerPrefsState extends ZaicodeComposerPrefs {
  update: (patch: Partial<ZaicodeComposerPrefs>) => void;
  reset: () => void;
}

export const useZaicodeComposerPrefs = create<ZaicodeComposerPrefsState>((set, get) => {
  const persist = (next: ZaicodeComposerPrefs) => {
    const normalized = normalizeZaicodeComposerPrefs(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // preference only
    }
    set(normalized);
  };
  return {
    ...load(),
    update: (patch) => {
      const current = get();
      const next = {} as ZaicodeComposerPrefs;
      for (const key of Object.keys(ZAICODE_COMPOSER_DEFAULT_PREFS) as (keyof ZaicodeComposerPrefs)[]) next[key] = current[key];
      persist({ ...next, ...patch });
    },
    reset: () => persist(ZAICODE_COMPOSER_DEFAULT_PREFS),
  };
});

/** Live preset apply (T-208): take the stored composer prefs without reloading the window. */
export function reloadZaicodeComposerPrefs(): void {
  useZaicodeComposerPrefs.setState(load());
}
