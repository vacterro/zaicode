import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * SRC-610:R009 (performance audit H3): a project with no SAIPEN store was read
 * and failed on every tick. The renderer poller backs off on absence and keeps
 * its live cadence otherwise.
 */
test("the SAIPEN poller backs off on absence and keeps its live cadence otherwise", () => {
  const saipen = readFileSync(new URL("../src/zaicode/zaicodeSaipen.ts", import.meta.url), "utf8");
  assert.match(saipen, /export const ZAICODE_SAIPEN_MISSING_POLL_MS = 60_000;/);
  // No store: the host answers neither a snapshot nor a reason; ask again in a minute.
  assert.match(
    saipen,
    /\} else \{\s*this\.lastReadAt = -1;\s*if \(this\.snapshot !== null\) this\.emit\(null\);\s*delay = ZAICODE_SAIPEN_MISSING_POLL_MS;/,
  );
  assert.match(saipen, /delay = READ_ERROR_POLL_MS;/);
  assert.match(saipen, /const POLL_MS = 3000;/, "a live project keeps its 3 s cadence");
});
