export const ZAICODE_PRESENTATIONS = [
  { id: "classic", labelId: "zaicode.settings.presentation.classic.label", hintId: "zaicode.settings.presentation.classic.hint" },
  { id: "simple-boxes", labelId: "zaicode.settings.presentation.simple-boxes.label", hintId: "zaicode.settings.presentation.simple-boxes.hint" },
  { id: "flat", labelId: "zaicode.settings.presentation.flat.label", hintId: "zaicode.settings.presentation.flat.hint" },
  { id: "minimal", labelId: "zaicode.settings.presentation.minimal.label", hintId: "zaicode.settings.presentation.minimal.hint" },
] as const;
export type ZaicodePresentation = typeof ZAICODE_PRESENTATIONS[number]["id"];
export function normalizeZaicodePresentation(value: string | null, legacyBevels = true): ZaicodePresentation {
  return ZAICODE_PRESENTATIONS.find((preset) => preset.id === value)?.id ?? (legacyBevels ? "classic" : "simple-boxes");
}
/** Presentation only: semantic palette variables and existing disabled/hover rules survive. */
export const ZAICODE_PRESENTATION_CSS = `
html[data-zaicode-style]:not([data-zaicode-style="classic"]) :is(button,[role="button"],input,textarea,[data-slot$="content"],[data-slot="select-trigger"]) {
  box-shadow: none !important;
  border-radius: 0 !important;
}
html[data-zaicode-style="simple-boxes"] :is(button,[role="button"],input,textarea,[data-slot$="content"],[data-slot="select-trigger"]) {
  border: 1px solid var(--color-border);
}
html[data-zaicode-style="flat"] :is(button,[role="button"]) { border-color: var(--color-border); }
html[data-zaicode-style="minimal"] :is(button,[role="button"]):not(:hover):not(:focus-visible):not([aria-pressed="true"]):not([aria-selected="true"]) { border-color: transparent; }
html[data-zaicode-style]:not([data-zaicode-style="classic"]) :is(button,[role="button"],input,textarea):focus-visible {
  outline: 1px solid var(--color-input-border-focused, var(--color-brand)) !important;
  outline-offset: 2px;
}
html[data-zaicode-style]:not([data-zaicode-style="classic"]) :is(button,[role="button"]):hover:not(:disabled) { border-color: var(--color-border-hover); }
`;
