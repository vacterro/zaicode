import assert from "node:assert/strict";
import test from "node:test";
import { ZAICODE_BUILT_IN_AGENT_TEMPLATES } from "../src/zaicode/zaicodeTemplates.js";

// SAIPEN 0.x projects carry the canonical `.saipen/` store (its `format` reads
// `saipen-rebirth 1`); `.saipen0/` is only the transitional layout. An agent told
// to look for `.saipen0/` alone would treat every canonical project as plain.
test("built-in agents recognize a canonical SAIPEN store, not only .saipen0/", () => {
  const readers = ZAICODE_BUILT_IN_AGENT_TEMPLATES.filter((template) => /saipen json/.test(template.instructions));
  assert.ok(readers.length >= 6, `templates that read saipen json: ${readers.map((template) => template.id).join(", ")}`);
  for (const template of readers) {
    assert.match(template.instructions, /`\.saipen\/` whose `format` reads `saipen-rebirth 1`/, template.id);
  }
  for (const template of ZAICODE_BUILT_IN_AGENT_TEMPLATES) {
    const text = `${template.description}\n${template.instructions}`;
    assert.doesNotMatch(text, /(?:with|carries|Without) \.saipen0\//, template.id);
    assert.doesNotMatch(text, /\(\.saipen0\/\)|\.saipen0\/ store/, template.id);
  }
});
