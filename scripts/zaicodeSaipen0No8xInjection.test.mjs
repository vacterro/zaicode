import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

/**
 * SAIPEN 0.0.1 integration, step (b): the retired 8.x protocol injection is
 * gone from normal operation — the `saipen` skill the browser-use plugin used
 * to carry for that generation, and the 8.x protocol blocks in the workspace
 * `AGENTS.md` / `CLAUDE.md`.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("the retired 8.x saipen skill is not injected into browser-use sessions", () => {
  assert.equal(
    existsSync(resolve(repoRoot, "apps/zcode-cli/packages/browser-use-plugin/skills/saipen")),
    false,
  );
});

test("workspace AGENTS.md / CLAUDE.md carry no 8.x SAIPEN protocol instruction", () => {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const path = resolve(repoRoot, "..", name);
    if (!existsSync(path)) continue; // standalone zcode clone: no workspace root above it
    const text = readFileSync(path, "utf8");
    assert.doesNotMatch(text, /<!--\s*SAIPEN:BEGIN/, `${name} still carries the 8.x block`);
    assert.doesNotMatch(text, /saipen continue/, `${name} still points at the 8.x continue command`);
    assert.doesNotMatch(text, /\.saipen\/STATE\.md/, `${name} still points at the 8.x state`);
    assert.doesNotMatch(text, /saipen start\b/, `${name} still points at the 8.x start command`);
  }
});

test("built-in agent templates carry no 8.x SAIPEN launcher/protocol instructions", () => {
  const source = readFileSync(
    resolve(repoRoot, "packages/services/src/zaicode/zaicodeTemplates.ts"),
    "utf8",
  );
  assert.doesNotMatch(source, /\.saipen\/STATE\.md/);
  assert.doesNotMatch(source, /SAIPEN launcher/);
  assert.doesNotMatch(source, /SAIPEN board/);
  assert.match(source, /saipen json/);
});

// SAIHANDOFF 20261216-225001 DO 1: on Windows `.saipen/STATE.md` is the same file
// as the 0.x checkpoint `.saipen/state.md`, so a ZAICODE writer of an 8.x store
// file would destroy the checkpoint of every migrated project. No production
// source names an 8.x store file, the 8.x SAIPEN_HOME opt-in, the guard hook, the
// 8.x launchers or the machine-wide 8.x runtime outside a comment.
test("production source names no 8.x SAIPEN store file, home, guard or launcher", () => {
  const roots = [];
  for (const base of ["packages", "apps/zcode-cli/packages"]) {
    for (const name of readdirSync(resolve(repoRoot, base))) {
      const src = resolve(repoRoot, base, name, "src");
      if (existsSync(src)) roots.push(src);
    }
  }
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/^(node_modules|dist|test|tests|__tests__)$/.test(entry.name)) walk(path);
      } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
        files.push(path);
      }
    }
  };
  roots.forEach(walk);
  assert.ok(files.length > 1000, `scanned ${files.length} files under ${roots.length} src roots`);
  const rules = {
    "8.x store file": /\.saipen[\\/]+(?:STATE|BOARD|LOG)\.md|["'`](?:STATE|BOARD|LOG)\.md["'`]/,
    "8.x SAIPEN_HOME": /\bSAIPEN_HOME\b/,
    "8.x guard hook": /saipen-guard/,
    "8.x launcher": /saipen\.cmd|tools[\\/]+saipen\.py/i,
    "8.x machine runtime": /ProgramData[\\/]+SAI[\\/]+SAIPEN/i,
  };
  const hits = [];
  for (const file of files) {
    readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      for (const [rule, pattern] of Object.entries(rules)) {
        if (pattern.test(line)) hits.push(`${rule}: ${file.slice(repoRoot.length + 1)}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});
