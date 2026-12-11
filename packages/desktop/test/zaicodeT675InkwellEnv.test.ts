import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInkwellHostEnv } from "../src/main/inkwellEnv.js";

/**
 * T-675: what agents actually receive. The inkwell pointer is always present;
 * the temp redirect appears only for an operator-configured folder.
 */

test("T-675: agents always get the inkwell pointer", () => {
  const env = buildInkwellHostEnv("C:\\Users\\me\\AppData\\Local\\Temp\\zcode-inkwell", null);
  assert.equal(env.ZCODE_INKWELL_DIR, "C:\\Users\\me\\AppData\\Local\\Temp\\zcode-inkwell");
});

test("T-675: the default inkwell leaves the system temp variables untouched", () => {
  const env = buildInkwellHostEnv("C:\\Temp\\zcode-inkwell", null);
  assert.equal("TEMP" in env, false, "no TEMP override for the default folder");
  assert.equal("TMP" in env, false);
  assert.equal("TMPDIR" in env, false);
});

test("T-675: a custom inkwell on another drive redirects every temp variable", () => {
  const env = buildInkwellHostEnv("V:\\_SAVE_V\\ZAICODE_INKWELL", "V:\\_SAVE_V\\ZAICODE_INKWELL");
  assert.equal(env.ZCODE_INKWELL_DIR, "V:\\_SAVE_V\\ZAICODE_INKWELL");
  assert.equal(env.TEMP, "V:\\_SAVE_V\\ZAICODE_INKWELL");
  assert.equal(env.TMP, "V:\\_SAVE_V\\ZAICODE_INKWELL");
  assert.equal(env.TMPDIR, "V:\\_SAVE_V\\ZAICODE_INKWELL");
  // The pointer and the redirect agree: two different roots would scatter scratch work.
  assert.equal(env.TEMP, env.ZCODE_INKWELL_DIR);
});
