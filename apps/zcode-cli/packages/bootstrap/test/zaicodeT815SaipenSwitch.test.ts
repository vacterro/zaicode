import assert from "node:assert/strict";
import test from "node:test";
import { resolveSaipenForSession, updateQualityPolicy } from "../src/zcode-protocol/quality-policy.js";

/** T-815: the Host's switch reaches resident sessions at once and new ones at creation. */
const WORKSPACE = { workspaceKey: "proj-key", workspacePath: "C:/proj", workspaceIdentity: "proj-key" };

function contextWith(sessions: Array<{ id: string; workspace: typeof WORKSPACE }>) {
  const patches: Record<string, Array<{ saipenEnabled?: boolean }>> = {};
  const records = sessions.map(({ id, workspace }) => {
    patches[id] = [];
    return {
      workspace,
      app: {
        sessionId: id,
        runtime: { updateConfig: (patch: { saipenEnabled?: boolean }) => void patches[id]!.push(patch) },
      },
    };
  });
  const context = {
    appRuntimePreferences: { qualityPolicy: null },
    sessions: new Map(records.map((entry) => [entry.app.sessionId, entry])),
    logger: undefined,
  };
  return { context: context as never, patches };
}

test("T815-B1: unknown workspaces are on; a session beats its project", async () => {
  const { context } = contextWith([]);
  assert.equal(resolveSaipenForSession(context, { workspacePath: "C:/proj", sessionID: "s1" }), true);
  await updateQualityPolicy(context, {
    workspace: WORKSPACE,
    policy: null,
    saipen: { project: false, sessions: { s1: true } },
  });
  assert.equal(resolveSaipenForSession(context, { workspacePath: "C:/proj", sessionID: "s1" }), true);
  assert.equal(resolveSaipenForSession(context, { workspacePath: "C:/proj", sessionID: "s2" }), false);
  assert.equal(resolveSaipenForSession(context, { projectID: "proj-key" }), false);
  assert.equal(resolveSaipenForSession(context, { workspacePath: "C:/other", sessionID: "s2" }), true);
});

test("T815-B2: resident sessions are switched without a restart, and a silent push changes nothing", async () => {
  const other = { workspaceKey: "other", workspacePath: "C:/other", workspaceIdentity: "other" };
  const { context, patches } = contextWith([
    { id: "s1", workspace: WORKSPACE },
    { id: "s2", workspace: WORKSPACE },
    { id: "s3", workspace: other },
  ]);
  await updateQualityPolicy(context, {
    workspace: WORKSPACE,
    policy: null,
    saipen: { project: true, sessions: { s2: false } },
  });
  assert.equal(patches.s1!.at(-1)?.saipenEnabled, true);
  assert.equal(patches.s2!.at(-1)?.saipenEnabled, false);
  assert.notEqual(patches.s3!.at(-1)?.saipenEnabled, false);
  await updateQualityPolicy(context, { workspace: WORKSPACE, policy: null });
  assert.equal(patches.s2!.at(-1)?.saipenEnabled, false, "an omitted switch is unchanged, not reset");
});
