import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ServiceChannels } from "@zcode/shared";

// T-802 s15: the operator asked for optimAIzr to leave the product, not only its button.
// Ordinary usage statistics stay: the four tabs read the router snapshot, not the engine.

const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (/\.(ts|tsx|js|cjs|mjs)$/.test(entry.name)) yield path;
  }
}

test("T-802 no product source refers to the removed optimization engine", () => {
  const left: string[] = [];
  for (const name of ["client", "desktop", "services", "shared", "ui"]) {
    for (const file of sources(join(packages, name, "src"))) {
      if (/optimaizr|ZaicodeOptimization|usageEfficiency|tabEfficiency/i.test(readFileSync(file, "utf8"))) left.push(file);
    }
  }
  assert.deepEqual(left, []);
  assert.equal(Object.values(ServiceChannels).includes("zaicode-optimization" as never), false);
  assert.equal(Object.values(ServiceChannels).includes("zaicode-stats" as never), true);
});

test("T-802 the usage page keeps its four native tabs", () => {
  const view = readFileSync(join(packages, "ui", "src", "zaicode", "ZaicodeUsageView.tsx"), "utf8");
  assert.match(view, /\["recent", "models", "providers", "accounts"\] as const/);
});
