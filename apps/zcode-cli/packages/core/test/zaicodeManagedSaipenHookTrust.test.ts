import assert from "node:assert/strict";
import { test } from "node:test";
import type { CanonicalWorkspaceHookEntry, WorkspaceHookBundleSnapshot } from "@zcode/contracts";
import { InMemoryWorkspaceHookPolicyProvider } from "../src/hooks/workspace-hook-policy.js";
import { WorkspaceHookTrustCoordinator } from "../src/hooks/workspace-hook-trust-coordinator.js";

/**
 * SAIPEN's own continuity hooks (`saipen init --claude`) are admitted without a
 * per-project trust prompt (operator, 2026-12-17: a Trust button and an "off"
 * switch on three identical rows in every SAIPEN project confused the user and
 * left SAIPEN inert). Deny, `allow_trusted_only`, a corrupt store and an
 * explicit revoke still win; any other hook still waits for trust.
 */

const SAIPEN = '"C:/Users/op/.saipen/bin/saipen.exe" hook claude';
const isManagedHook = (entry: CanonicalWorkspaceHookEntry) => entry.command === SAIPEN;

function entry(index: number, event: CanonicalWorkspaceHookEntry["event"], command: string) {
  return {
    reviewItemId: `item-${index}`,
    event,
    matcherIndex: 0,
    hookIndex: index,
    sourceFileIndex: 0,
    sourceRelativePath: ".claude/settings.local.json",
    matcher: null,
    command,
    resolvedTimeoutMs: 60_000,
    resolvedMaxOutputBytes: 65_536,
    sourceRootEnabled: true,
    declarationEnabled: true,
    runtimeHooksEnabled: true,
    configuredEnabled: true,
    editable: false,
    declarationDigestAlgorithm: "sha256",
    hookDeclarationDigest: String(index).repeat(64).slice(0, 64),
    type: "command",
  } as CanonicalWorkspaceHookEntry;
}

const snapshot = {
  schemaVersion: 1,
  workspaceIdentity: "ws-1",
  discoveredAt: "2026-12-17T12:00:00.000Z",
  sourceFiles: [
    {
      canonicalPath: "C:/proj/.claude/settings.local.json",
      baseDir: "C:/proj",
      discoveryOrder: 0,
      configFileKind: ".claude/settings.local.json",
      explicitProjectConfig: false,
      editable: false,
      hooksRoot: { enabled: true },
    },
  ],
  hooks: [
    entry(1, "SessionStart", SAIPEN),
    entry(2, "UserPromptSubmit", SAIPEN),
    entry(3, "Stop", SAIPEN),
    entry(4, "Stop", "python format.py"),
  ],
  digestAlgorithm: "sha256",
  bundleDigest: "f".repeat(64),
} as unknown as WorkspaceHookBundleSnapshot;

function evaluate(coordinator: WorkspaceHookTrustCoordinator) {
  return coordinator.evaluateSnapshot({ snapshot }).items.map((item) => [item.trustState, item.effectiveRunnable]);
}

test("SAIPEN's own hooks run without a prompt; another hook still waits for trust", () => {
  const coordinator = new WorkspaceHookTrustCoordinator({ coordinatorEpoch: "e", isManagedHook });
  assert.deepEqual(evaluate(coordinator), [
    ["trusted_persistent", true],
    ["trusted_persistent", true],
    ["trusted_persistent", true],
    ["pending_trust", false],
  ]);
});

test("an explicit revoke of a SAIPEN hook wins over the managed default", () => {
  const coordinator = new WorkspaceHookTrustCoordinator({ coordinatorEpoch: "e", isManagedHook });
  coordinator.revoke({ workspaceIdentity: "ws-1", hookDeclarationDigests: [snapshot.hooks[2]!.hookDeclarationDigest] });
  assert.deepEqual(evaluate(coordinator)[2], ["revoked", false]);
});

test("deny, allow_trusted_only and a corrupt store are never bypassed", () => {
  const deny = new WorkspaceHookTrustCoordinator({
    coordinatorEpoch: "e",
    isManagedHook,
    policyProvider: new InMemoryWorkspaceHookPolicyProvider({ mode: "deny", reason: "org", policyRevision: "1" }),
  });
  assert.deepEqual(evaluate(deny)[0], ["blocked_policy", false]);

  const trustedOnly = new WorkspaceHookTrustCoordinator({
    coordinatorEpoch: "e",
    isManagedHook,
    policyProvider: new InMemoryWorkspaceHookPolicyProvider({ mode: "allow_trusted_only", policyRevision: "1" }),
  });
  assert.deepEqual(evaluate(trustedOnly)[0], ["blocked_policy", false]);

  const corrupt = new WorkspaceHookTrustCoordinator({ coordinatorEpoch: "e", isManagedHook });
  corrupt.replacePersistentTrustRecords([], { status: "corrupt" } as never);
  assert.deepEqual(evaluate(corrupt)[0], ["blocked_untrusted", false]);
});

test("without the predicate the default rule only manages the operator's real SAIPEN binary", () => {
  // The default resolves SAIPEN's home on this machine; a made-up path never matches it.
  const coordinator = new WorkspaceHookTrustCoordinator({ coordinatorEpoch: "e" });
  const states = coordinator
    .evaluateSnapshot({
      snapshot: { ...snapshot, hooks: [entry(5, "Stop", '"Z:/nowhere/saipen.exe" hook claude')] } as WorkspaceHookBundleSnapshot,
    })
    .items.map((item) => item.trustState);
  assert.deepEqual(states, ["pending_trust"]);
});
