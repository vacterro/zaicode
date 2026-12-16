import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveOperatorIngressHook, attemptOperatorIngress } from "../src/zcode-protocol-v4/commands/operator-ingress.js";
import { saipenContractHome } from "../src/zcode-protocol-v4/response-contract-admission.js";
import { resolveSaipenHome } from "../src/zcode-protocol-v4/commands/continue-owner.js";
import { createNodeSkillAdapter } from "@zcode/adapters/skills";

test("managed ingress never falls back to external hooks, a project-selected engine or an 8.x hook", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-ingress-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const foreign = join(root, ".zcode", "hooks", "saipen-guard.py");
  mkdirSync(join(root, ".zcode", "hooks"), { recursive: true });
  writeFileSync(foreign, "raise Exception()");
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "STATE.md"), 'saipen_home: "foreign"');
  const env = { HOME: root, SAIPEN_HOME: "foreign", ZAICODE_INSTALL_ROOT: root, ZAICODE_INSTALL_POLICY: "MANAGED_INSTALL" };
  assert.equal(resolveOperatorIngressHook({ HOME: root }), foreign);
  assert.equal(resolveOperatorIngressHook(env), null);
  // SAIPEN 0.x only: a managed suite has no 8.x home, whatever the project state or SAIPEN_HOME say.
  assert.equal(resolveSaipenHome(root, env), null);
  assert.equal(saipenContractHome(root, env), null);
  const result = await attemptOperatorIngress({ text: "hello", messageId: "m", sessionId: "s", projectPath: root, env });
  assert.equal(result.delivered, false);
  assert.equal(result.sealed, false);
  const local = join(root, ".zaicode", "home", ".zcode", "hooks");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, "saipen-guard.py"), "");
  // A guard hook an older suite left in the agent home is not used either.
  assert.equal(resolveOperatorIngressHook(env), null);
});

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
