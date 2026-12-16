import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
