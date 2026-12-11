import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// This lane imports `@zcode/adapters/*` through the package exports map, so every
// storage assertion runs against `packages/adapters/dist`. A change in adapters
// src is invisible until that package is rebuilt, which makes a green bootstrap
// result describe code that is not in the tree. This guard compares the two
// trees so the staleness fails loudly instead of silently; it is the only
// witness that the rest of the suite is talking about current bytes.
const testDirectory = dirname(fileURLToPath(import.meta.url));
const adaptersRoot = resolve(testDirectory, "../../adapters");
const adaptersSrc = join(adaptersRoot, "src");
const adaptersDist = join(adaptersRoot, "dist");

// Filesystem timestamps are coarse enough that a rebuild landing in the same
// second as the edit it compiled must not be reported as stale.
const CLOCK_TOLERANCE_MS = 2_000;

function collect(directory: string, suffix: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...collect(absolute, suffix));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(suffix)) {
      found.push(absolute);
    }
  }
  return found;
}

test("the adapters dist the bootstrap lane imports is not stale", () => {
  assert.ok(
    existsSync(join(adaptersDist, "storage", "index.js")),
    "packages/adapters/dist is missing; the bootstrap lane cannot import @zcode/adapters at all",
  );

  const sources = collect(adaptersSrc, ".ts")
    .filter((file) => !file.endsWith(".d.ts"))
    .map((file) => relative(adaptersSrc, file).replace(/\\/g, "/"));
  assert.ok(sources.length > 0, "packages/adapters/src carries no TypeScript sources");

  const disagree: string[] = [];
  for (const source of sources) {
    const distRelative = source.replace(/\.ts$/, ".js");
    const distPath = join(adaptersDist, distRelative);
    if (!existsSync(distPath)) {
      disagree.push(`dist/${distRelative} is missing for src/${source}`);
      continue;
    }
    if (statSync(join(adaptersSrc, source)).mtimeMs > statSync(distPath).mtimeMs + CLOCK_TOLERANCE_MS) {
      disagree.push(`src/${source} is newer than dist/${distRelative}`);
    }
  }

  assert.deepEqual(
    disagree,
    [],
    `@zcode/adapters dist does not match src; run: pnpm --filter @zcode/adapters build\n${disagree
      .slice(0, 10)
      .join("\n")}${disagree.length > 10 ? `\n...and ${disagree.length - 10} more` : ""}`,
  );
});
