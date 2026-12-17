import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFileWorkspaceHookTrustStore } from "@zcode/adapters/storage";
import { createWorkspaceHookRuntimeSecurity } from "../src/app/workspace-hook-trust.js";
import {
  discoverWorkspaceHookSnapshot,
  grantWorkspaceHookTrust,
  inspectWorkspaceHookTrust,
  revokeWorkspaceHookTrustCli,
} from "../src/workspace-hook-trust-cli.js";

/**
 * T42: SAIPEN's own hooks run without a trust record, so deleting records could
 * not revoke them: `zcode hooks trust revoke` had no effect, and a revoke inside
 * a session was forgotten by the next one. A revoke is now written down, the
 * next session honours it, and only an explicit grant admits the hook again.
 */

const FORMATTER = "python format.py";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "zaicode-t42-home-"));
  const project = mkdtempSync(join(tmpdir(), "zaicode-t42-project-"));
  const saipenHome = join(home, ".saipen");
  const exe = join(saipenHome, "bin", process.platform === "win32" ? "saipen.exe" : "saipen");
  mkdirSync(join(saipenHome, "bin"), { recursive: true });
  writeFileSync(exe, "");
  const command = `"${exe.replaceAll("\\", "/")}" hook claude`;
  const row = (text: string) => ({ hooks: [{ type: "command", command: text }] });
  mkdirSync(join(project, ".claude"));
  writeFileSync(
    join(project, ".claude", "settings.local.json"),
    JSON.stringify({
      hooks: { SessionStart: [row(command)], Stop: [row(command), row(FORMATTER)] },
    }),
  );
  const userConfigPath = join(home, "config.json");
  writeFileSync(userConfigPath, JSON.stringify({ storage: { dir: join(home, "store") } }));
  const previous = process.env.SAIPEN0_HOME;
  process.env.SAIPEN0_HOME = saipenHome;
  return {
    home,
    project,
    target: { workspacePath: project, userConfigPath },
    security: join(home, "store", "security"),
    dispose() {
      if (previous === undefined) delete process.env.SAIPEN0_HOME;
      else process.env.SAIPEN0_HOME = previous;
      rmSync(home, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

async function cliStates(f: Fixture): Promise<string[]> {
  const status = await inspectWorkspaceHookTrust(f.target);
  return status.items.map((item) =>
    `${item.event} ${item.displayCommand === FORMATTER ? "formatter" : "saipen"} ${item.trustState}`,
  ).sort();
}

/** A fresh session: its own coordinator, loaded from disk only. */
async function sessionStates(f: Fixture): Promise<{ pending: number }> {
  const snapshot = await discoverWorkspaceHookSnapshot({ ...f.target, workspaceIdentity: f.project });
  let pending = -1;
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const security = createWorkspaceHookRuntimeSecurity({
    emitAdmissionEvent: async (event) => {
      pending = event.payload.pendingCount;
    },
    logger: logger as never,
    runtimeRoot: {} as never,
    sessionId: "sess_t42" as never,
    snapshot,
    userConfigPath: f.target.userConfigPath,
    workingDirectory: f.project,
    workspaceHookTrustEnabled: true,
  });
  assert.ok(security);
  await security.reloadTrust();
  return { pending };
}

test("revoke --all reaches SAIPEN's own hooks and outlives the process", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await cliStates(f), [
      "SessionStart saipen trusted_persistent",
      "Stop formatter pending_trust",
      "Stop saipen trusted_persistent",
    ]);
    assert.deepEqual(await sessionStates(f), { pending: 1 });

    await revokeWorkspaceHookTrustCli({ ...f.target, all: true });
    assert.deepEqual(await cliStates(f), [
      "SessionStart saipen pending_trust",
      "Stop formatter pending_trust",
      "Stop saipen pending_trust",
    ]);
    assert.deepEqual(await sessionStates(f), { pending: 3 });
  } finally {
    f.dispose();
  }
});

test("an explicit grant admits a revoked SAIPEN hook again; a second revoke takes it back", async () => {
  const f = fixture();
  try {
    const before = await inspectWorkspaceHookTrust(f.target);
    const digest = before.items.find((item) => item.event === "SessionStart")!.hookDeclarationDigest;
    const one = { ...f.target, hookDeclarationDigests: [digest] };
    await revokeWorkspaceHookTrustCli(one);
    assert.equal((await cliStates(f))[0], "SessionStart saipen pending_trust");
    assert.equal((await cliStates(f))[2], "Stop saipen trusted_persistent");
    await grantWorkspaceHookTrust(one);
    assert.equal((await cliStates(f))[0], "SessionStart saipen trusted_persistent");
    assert.deepEqual(await sessionStates(f), { pending: 1 });
    await revokeWorkspaceHookTrustCli(one);
    assert.equal((await cliStates(f))[0], "SessionStart saipen pending_trust");
    assert.deepEqual(await sessionStates(f), { pending: 2 });
  } finally {
    f.dispose();
  }
});

test("the trust store file keeps its v1 shape, so an older build still reads it", async () => {
  const f = fixture();
  try {
    await revokeWorkspaceHookTrustCli({ ...f.target, all: true });
    const store = JSON.parse(readFileSync(join(f.security, "workspace-hook-trust-v1.json"), "utf8"));
    assert.deepEqual(store, { schemaVersion: 1, records: [] });
    assert.ok(existsSync(join(f.security, "workspace-hook-revocations-v1.json")));
  } finally {
    f.dispose();
  }
});

test("an unreadable revocations file fails closed and is never overwritten", async () => {
  const f = fixture();
  try {
    mkdirSync(f.security, { recursive: true });
    const path = join(f.security, "workspace-hook-revocations-v1.json");
    writeFileSync(path, "{ torn");
    assert.equal((await cliStates(f))[0], "SessionStart saipen pending_trust");
    assert.deepEqual(await sessionStates(f), { pending: 3 });
    await assert.rejects(revokeWorkspaceHookTrustCli({ ...f.target, all: true }), /unreadable/);
    assert.equal(readFileSync(path, "utf8"), "{ torn");
    const store = createFileWorkspaceHookTrustStore({
      filePath: join(f.security, "workspace-hook-trust-v1.json"),
    });
    assert.equal(await store.loadRevocations(), undefined);
  } finally {
    f.dispose();
  }
});
