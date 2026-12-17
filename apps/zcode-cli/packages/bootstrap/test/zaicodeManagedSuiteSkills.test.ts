import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNodeSkillAdapter } from "@zcode/adapters/skills";

test("managed suite discovers skills from the private suite home without polluting the user profile", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-managed-skills-"));
  const emptyHome = join(root, "empty-user-home");
  const project = join(root, "project");
  const suiteRoot = join(root, "suite");
  const cavemanDir = join(suiteRoot, ".zaicode", "home", ".agents", "skills", "caveman");
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(cavemanDir, { recursive: true });
  writeFileSync(
    join(cavemanDir, "SKILL.md"),
    "---\nname: caveman\ndescription: Compressed communication mode\n---\nSpeak terse.\n",
  );
  const prevPolicy = process.env.ZAICODE_INSTALL_POLICY;
  const prevRoot = process.env.ZAICODE_INSTALL_ROOT;
  process.env.ZAICODE_INSTALL_POLICY = "MANAGED_INSTALL";
  process.env.ZAICODE_INSTALL_ROOT = suiteRoot;
  t.after(() => {
    if (prevPolicy === undefined) delete process.env.ZAICODE_INSTALL_POLICY;
    else process.env.ZAICODE_INSTALL_POLICY = prevPolicy;
    if (prevRoot === undefined) delete process.env.ZAICODE_INSTALL_ROOT;
    else process.env.ZAICODE_INSTALL_ROOT = prevRoot;
    rmSync(root, { recursive: true, force: true });
  });
  const adapter = createNodeSkillAdapter({ homeDirectory: emptyHome });
  const outcome = await adapter.discoverSkills({ workingDirectory: project });
  assert.ok(
    outcome.skills.some((s) => s.name === "caveman" && s.path.toLowerCase().startsWith(suiteRoot.toLowerCase())),
    "caveman skill must be discovered from private managed suite home",
  );
});
