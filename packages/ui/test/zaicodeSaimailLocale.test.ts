import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { MESSAGES } from "../src/i18n/messages.js";

/**
 * SAIMAIL localization contract: the reader popover and every SAIMAIL surface
 * render through `zaicode.saimail.*` bundle keys, never hardcoded English.
 * Russian is the operator's proof language (screenshot: "No unread letters."
 * under a Russian locale); Estonian is the project reply language; `ded` is
 * the Russian voice variant. Other locales carry the English source text as
 * placeholders — the parity test pins the key sets, this test pins that the
 * three operator locales are REAL translations, not English copies.
 */

const UI = join(import.meta.dirname, "..", "src");
const read = (relative: string) => readFileSync(join(UI, relative), "utf8");

const SAIMAIL_KEYS = Object.keys(MESSAGES["en-US"]!).filter((key) => key.startsWith("zaicode.saimail."));

test("every zaicode.saimail.* key has a real ru/et translation (never the English copy)", () => {
  assert.ok(SAIMAIL_KEYS.length >= 90, `expected the full SAIMAIL key set, got ${SAIMAIL_KEYS.length}`);
  for (const key of SAIMAIL_KEYS) {
    const en = MESSAGES["en-US"]![key]!;
    for (const locale of ["ru-RU", "et-EE"] as const) {
      const value = MESSAGES[locale]![key];
      assert.ok(value && value.length > 0, `${locale}/${key} must exist`);
      assert.notEqual(value, en, `${locale}/${key} must not be the English copy`);
    }
    const ded = MESSAGES["ded"]![key];
    assert.ok(ded && ded.length > 0, `ded/${key} must exist`);
  }
});

test("the reported screenshot string is localized in ru/et/ded", () => {
  assert.equal(MESSAGES["en-US"]!["zaicode.saimail.reader.noUnread"], "No unread letters.");
  assert.equal(MESSAGES["ru-RU"]!["zaicode.saimail.reader.noUnread"], "Непрочитанных писем нет.");
  assert.equal(MESSAGES["et-EE"]!["zaicode.saimail.reader.noUnread"], "Lugemata kirju ei ole.");
  assert.equal(MESSAGES["ded"]!["zaicode.saimail.reader.noUnread"], "Непрочитанных писем нет.");
});

test("SAIMAIL surfaces contain no hardcoded user-visible English literals", () => {
  // The exact phrases that rendered English under a Russian locale.
  const banned = [
    "No unread letters.",
    "No read letters.",
    "Bodies open only by your click",
    "This build cannot open letters directly",
    "Headers only. Open a letter to read it.",
    "SAIMAIL is off. Click to set up",
    "Create mailbox here",
    "Send test letter",
    "message(s) wait on the desk",
    "no topic",
  ];
  const surfaces = [
    "zaicode/ZaicodeSaimailReaderPopover.tsx",
    "zaicode/ZaicodeSaimailHeaderButton.tsx",
    "settings/ZaicodeSaimailSettings.tsx",
    "zaicode/ZaicodeHomeScreen.tsx",
    "zaicode/home/ZaicodeHomeCards.tsx",
    "zaicode/zaicodeSaimailModel.ts",
    "zaicode/zaicodeSaimail.ts",
  ];
  for (const surface of surfaces) {
    const source = read(surface);
    for (const phrase of banned) {
      assert.equal(source.includes(phrase), false, `${surface} still hardcodes: ${phrase}`);
    }
  }
  // And the reader specifically goes through the bundle for its strings.
  const reader = read("zaicode/ZaicodeSaimailReaderPopover.tsx");
  assert.match(reader, /zaicode\.saimail\.reader\.noUnread/);
  assert.match(reader, /zaicode\.saimail\.reader\.ariaLabel/);
});

test("the pure model returns i18n ids, never display copy", () => {
  const model = read("zaicode/zaicodeSaimailModel.ts");
  assert.equal(model.includes("something found"), false, "kind words are bundle keys, not literals");
  assert.equal(model.includes("Hmm, maybe another one?"), false, "empty stages are bundle keys");
  assert.match(model, /zaicode\.saimail\.emptystage\./);
  assert.match(model, /saimailKindWordId/);
});
