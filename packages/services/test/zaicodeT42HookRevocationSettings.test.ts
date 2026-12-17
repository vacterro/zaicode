import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { serializeWorkspaceHookRevocations } from "@zcode/shared/workspace-hook-trust-store-file";
import { createHooksService } from "../src/hooks/hooksService.js";

/**
 * T42: the Hooks page reads trust from disk, apart from the runtime. After a
 * written revoke (or with an unreadable revocations file or a corrupt trust
 * store) it must not call SAIPEN's own hook trusted while the runtime blocks it.
 */
test("Hooks page follows a written revoke of SAIPEN's own hook", async () => {
  const home = mkdtempSync(join(tmpdir(), "zaicode-t42-settings-home-"));
  const project = mkdtempSync(join(tmpdir(), "zaicode-t42-settings-project-"));
  const names = ["HOME", "USERPROFILE", "SAIPEN0_HOME"] as const;
  const previous = names.map((name) => [name, process.env[name]] as const);
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.SAIPEN0_HOME = join(home, ".saipen");
    const exe = join(home, ".saipen", "bin", process.platform === "win32" ? "saipen.exe" : "saipen");
    mkdirSync(join(home, ".saipen", "bin"), { recursive: true });
    writeFileSync(exe, "");
    const hook = { type: "command", command: `"${exe.replaceAll("\\", "/")}" hook claude` };
    mkdirSync(join(project, ".claude"));
    writeFileSync(
      join(project, ".claude", "settings.local.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }),
    );
    const security = join(home, ".zcode", "security");
    mkdirSync(security, { recursive: true });
    const revocations = join(security, "workspace-hook-revocations-v1.json");
    const load = async () => {
      const { hooks } = await createHooksService().loadHooks({ workspacePath: project });
      const found = hooks.map((item) => item.workspaceHook).filter((item) => item !== undefined);
      assert.equal(found.length, 1);
      return found[0]!;
    };

    const before = await load();
    assert.equal(before.trustState, "trusted_persistent");

    const record = {
      workspaceIdentity: before.workspaceIdentity,
      hookDeclarationDigest: before.hookDeclarationDigest,
      revokedAt: "2026-12-17T14:00:00.000Z",
    };
    writeFileSync(
      revocations,
      serializeWorkspaceHookRevocations([{ ...record, workspaceIdentity: "another-project" }]),
    );
    assert.equal((await load()).trustState, "trusted_persistent");

    writeFileSync(revocations, serializeWorkspaceHookRevocations([record]));
    assert.equal((await load()).trustState, "pending_trust");

    writeFileSync(revocations, "{ torn");
    assert.equal((await load()).trustState, "pending_trust");

    rmSync(revocations);
    writeFileSync(join(security, "workspace-hook-trust-v1.json"), "{ torn");
    assert.equal((await load()).trustState, "pending_trust");
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});
