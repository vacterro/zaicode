import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// T-556: bootstrap imports @zcode/adapters through the package export map, i.e.
// dist/**. A src change in adapters is therefore invisible to every bootstrap
// test until `pnpm --filter @zcode/adapters build` runs, and a green or red
// bootstrap run can then describe bytes that are not in the tree. @zcode/shared
// exports src directly, so the two packages do not behave alike. This guard
// fails closed on that divergence: it asks only whether any adapters source is
// newer than the newest compiled output, which is exactly the condition under
// which this lane would be testing stale code.
const ADAPTERS_ROOT = fileURLToPath(new URL("../../adapters/", import.meta.url));

function newestMtimeMs(directory: string, suffixes: readonly string[]): number {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtimeMs(path, suffixes));
      continue;
    }
    if (!suffixes.some((suffix) => entry.name.endsWith(suffix))) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".d.ts")) continue;
    newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

test("T-556: adapters dist is not older than the adapters sources bootstrap imports", () => {
  const sourceNewest = newestMtimeMs(join(ADAPTERS_ROOT, "src"), [".ts"]);
  const distNewest = newestMtimeMs(join(ADAPTERS_ROOT, "dist"), [".js"]);

  assert.ok(sourceNewest > 0, "adapters src must exist");
  assert.ok(
    distNewest > 0,
    "adapters dist is missing: run `pnpm --filter @zcode/adapters build` before the bootstrap suite",
  );
  assert.ok(
    sourceNewest <= distNewest,
    `adapters src is newer than its dist by ${Math.round(sourceNewest - distNewest)}ms, so bootstrap tests ` +
      "would read compiled bytes that no longer match the tree: run `pnpm --filter @zcode/adapters build`",
  );
});
