import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// T-848 / SRC-648: "нужно сделать подобный текст читаемым либо увеличить шрифт".
// The persona prompt was a fixed 11 px monospace block that ignored the operator's
// UI font size; the same fixed 10-11 px sizes sat on other prose blocks.

const source = (relative: string) => readFileSync(join(import.meta.dirname, "../src", relative), "utf8");
const FIXED_TINY = /text-\[(9|10|11)px\]/;

test("the persona prompt and its preview use the readable, scalable type", () => {
  const persona = source("settings/ZaicodePersonaSettings.tsx");
  const textarea = persona.slice(persona.indexOf("<textarea"), persona.indexOf("/>", persona.indexOf("<textarea")));
  assert.match(textarea, /text-ui-base/, "prompt follows the UI font size");
  assert.match(textarea, /leading-relaxed/, "prompt lines have room");
  assert.doesNotMatch(textarea, /font-mono/, "prose is not set in the terminal face");
  const preview = persona.slice(persona.indexOf("data-zaicode-persona-preview"));
  assert.match(preview.slice(0, preview.indexOf("</pre>")), /text-ui-base/, "preview follows the UI font size");
  assert.doesNotMatch(persona, FIXED_TINY, "no fixed tiny size left in the persona settings");
});

test("similar prose blocks no longer use fixed 9-11 px type", () => {
  for (const file of [
    "settings/ZaicodeUpdatesSettings.tsx",
    "zaicode/ZaicodeAuditCampaignCard.tsx",
    "zaicode/director/ZaicodeDirectorConsolePanels.tsx",
    "zaicode/director/ZaicodeDirectorHandoffsPanel.tsx",
  ]) {
    const text = source(file);
    for (const block of text.match(/<(pre|textarea)\b[^>]*>/g) ?? []) {
      assert.doesNotMatch(block, FIXED_TINY, `${file}: ${block}`);
    }
  }
});
