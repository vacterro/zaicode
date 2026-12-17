import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isManagedSaipenHook } from "@zcode/shared/node";
import {
  buildWorkspaceHookBundleSnapshot,
  readWorkspaceHookProjectSources,
  resolveWorkspaceHookRuntimeRoot,
} from "@zcode/shared/workspace-hook-discovery";
import { fromProjectSnapshot } from "../src/hooks/workspaceHookSettingsModel.js";

/**
 * The Hooks page reads trust from the trust store file, apart from the runtime
 * coordinator. It must agree with it: SAIPEN's own hooks (exactly the file
 * `saipen init --claude` writes) show as trusted, with no Trust button and no
 * forced-off switch; any other project hook in the same file still needs trust.
 */

const EXE = "C:\\Users\\op\\.saipen\\bin\\saipen.exe";
const SAIPEN = '"C:/Users/op/.saipen/bin/saipen.exe" hook claude';

test("Hooks page: SAIPEN's own hooks are trusted, another project hook is not", async () => {
  const project = mkdtempSync(join(tmpdir(), "zaicode-managed-saipen-"));
  try {
    mkdirSync(join(project, ".claude"));
    const saipenHook = { hooks: [{ type: "command", command: SAIPEN }] };
    writeFileSync(
      join(project, ".claude", "settings.local.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [saipenHook],
          Stop: [saipenHook, { hooks: [{ type: "command", command: "python format.py" }] }],
          UserPromptSubmit: [saipenHook],
        },
      }),
    );
    const { sources } = await readWorkspaceHookProjectSources({ workingDirectory: project });
    const snapshot = buildWorkspaceHookBundleSnapshot({
      workspaceIdentity: project,
      workspacePath: project,
      sources,
      runtimeRoot: resolveWorkspaceHookRuntimeRoot(sources.map((source) => source.hooks)),
    });
    const hooks = fromProjectSnapshot({
      sources,
      snapshot,
      workspaceIdentity: project,
      workspacePath: project,
      persistentTrustedDigests: new Set(),
      isManagedHook: (entry) => isManagedSaipenHook(entry, { exe: EXE, platform: "win32" }),
    });
    const states = hooks
      .map((hook) => `${hook.event} ${hook.command} -> ${hook.workspaceHook?.trustState}`)
      .sort();
    assert.deepEqual(states, [
      `SessionStart ${SAIPEN} -> trusted_persistent`,
      `Stop ${SAIPEN} -> trusted_persistent`,
      "Stop python format.py -> pending_trust",
      `UserPromptSubmit ${SAIPEN} -> trusted_persistent`,
    ]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
