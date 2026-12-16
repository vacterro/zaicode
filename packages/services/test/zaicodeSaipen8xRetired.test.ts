// SAIPEN 8.x is retired (2026-12-16). The product must never pick up a
// machine-wide 8.x runtime (%ProgramData%\SAI\SAIPEN, restorable by its owner)
// nor install the 8.x global ingress hook. Projects reach SAIPEN 0.0.1 by the
// path of its own binary (resolveSaipen0Executable).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const repo = resolve(import.meta.dirname, "..", "..", "..");
const roots = [
  ...readdirSync(join(repo, "packages")).map((name) => join(repo, "packages", name, "src")),
  ...readdirSync(join(repo, "apps", "zcode-cli", "packages")).map((name) => join(repo, "apps", "zcode-cli", "packages", name, "src")),
];

function* sourceFiles(dir: string): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name)) yield path;
  }
}

test("no product source reaches the machine-wide SAIPEN 8.x runtime or installs its global hook", () => {
  const offenders: string[] = [];
  for (const root of roots) {
    for (const file of sourceFiles(root)) {
      const text = readFileSync(file, "utf8");
      if (/SAI[\\/]+SAIPEN/i.test(text) || /install_host_guard\.py/.test(text)) {
        offenders.push(relative(repo, file));
      }
    }
  }
  assert.deepEqual(offenders, []);
});
