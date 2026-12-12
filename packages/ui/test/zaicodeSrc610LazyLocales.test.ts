import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { MESSAGES } from "../src/i18n/messages.js";
import {
  FALLBACK_LOCALE_MESSAGES,
  getLocaleMessages,
  loadLocaleMessages,
  zcodeLoadableLocales,
} from "../src/i18n/localeMessages.js";

/**
 * SRC-610:R010 (performance audit H4): all 33 locales were imported
 * statically into every renderer window (15.5 MB chunk, 46.7 MB parsed heap;
 * one locale is 2.0 MB). Only en-US stays eager; the rest load on demand.
 */

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

test("every locale of the full map can be loaded, and nothing else", () => {
  assert.deepEqual(zcodeLoadableLocales().sort(), Object.keys(MESSAGES).sort());
});

test("only en-US is loaded before anyone asks", () => {
  assert.equal(getLocaleMessages("en-US"), MESSAGES["en-US"]);
  assert.equal(FALLBACK_LOCALE_MESSAGES, MESSAGES["en-US"]);
  assert.equal(getLocaleMessages("hr-HR"), undefined, "a locale nobody asked for is not loaded");
});

test("a requested locale loads its own messages once and is then synchronous", async () => {
  const first = loadLocaleMessages("et-EE");
  const second = loadLocaleMessages("et-EE");
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.deepEqual(a, MESSAGES["et-EE"]);
  assert.equal(getLocaleMessages("et-EE"), a);
});

test("an unknown locale resolves to the en-US fallback, never to keys", async () => {
  assert.equal(await loadLocaleMessages("xx-XX"), FALLBACK_LOCALE_MESSAGES);
  assert.equal(getLocaleMessages("xx-XX"), undefined);
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

test("no runtime module imports the eager all-locale map or a locale file directly", () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = file.slice(SRC.length).replaceAll("\\", "/");
    if (rel === "i18n/messages.ts" || rel === "i18n/localeMessages.ts" || rel.startsWith("i18n/locales/")) continue;
    const text = readFileSync(file, "utf8");
    if (/from\s+["'](?:@\/i18n\/|\.\.?\/(?:[\w.]+\/)*)messages\.js["']/.test(text)) offenders.push(`${rel}: messages.js`);
    if (/i18n\/locales\/|from\s+["']\.\/locales\//.test(text)) offenders.push(`${rel}: locale file`);
  }
  assert.deepEqual(offenders, []);
});

test("the eager import in the lazy module is en-US alone; the others are dynamic", () => {
  const text = readFileSync(join(SRC, "i18n", "localeMessages.ts"), "utf8");
  const staticImports = [...text.matchAll(/^import\s+\w+\s+from\s+"\.\/locales\/([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(staticImports, ["en-US.js"]);
  const dynamic = [...text.matchAll(/import\("\.\/locales\/([^"]+)\.js"\)/g)].map((m) => m[1]);
  assert.equal(dynamic.length, Object.keys(MESSAGES).length - 1);
});
