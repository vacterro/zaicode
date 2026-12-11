import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * SRC-373/T-521: the adapter is the only layer that knows whether anything went
 * out before a request-shaped failure. A pre-commit 400 that leaves through the
 * stream boundary must carry `streamOutputCommitted: false`; without it the
 * renderer's replay gate reads an unknown commit and refuses every deterministic
 * repair, so an autonomous recovery is never dispatched.
 */
test("a stream-boundary request failure carries the accumulated commit fact", () => {
  const source = readFileSync(
    new URL("../src/model/runner-stream.ts", import.meta.url),
    "utf8",
  );
  // Both synthetic business-error exits at the stream boundary.
  const synthetic = [...source.matchAll(/errorPhase: "stream",[\s\S]{0,400}?\}\),/g)].map(
    (match) => match[0],
  );
  assert.ok(synthetic.length >= 2, `both stream-boundary exits are present (${synthetic.length})`);
  for (const block of synthetic) {
    if (!block.includes("TerminalStreamChunkError")) continue;
    assert.match(
      block,
      /streamOutputCommitted/,
      "a TerminalStreamChunkError from the stream boundary states what was committed",
    );
  }
  // The ordinary no-retry exit carries the same fact already.
  assert.match(source, /streamOutputCommitted,[\s\S]{0,400}?commitProvenance/);
});
