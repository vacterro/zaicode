import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Window } from "happy-dom";

const happy = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { value: happy, configurable: true });
Object.defineProperty(globalThis, "document", { value: happy.document, configurable: true });
Object.defineProperty(globalThis, "localStorage", {
  value: happy.localStorage,
  configurable: true,
});

const {
  bindZaicodeSessionReplacement,
  clearAllZaicodeSessionFreshChatClaims,
  findZaicodeSessionReplacement,
  readZaicodeSessionFreshChatClaims,
  reconcileDirectorAfterSessionReplacement,
  resolveZaicodeSessionFallbackNavigation,
} = await import("../src/zaicode/zaicodeSessionFreshChatFallback.js");

test("T-752 E1: repeat selection before replacement is created opens usable draft (never dead idle pane) and binds once created", () => {
  clearAllZaicodeSessionFreshChatClaims();

  // First click on confirmed-missing session -> claims incident and opens draft
  const first = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_1",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 1000,
    saipenPhase: "BUILD",
    saipenTicket: "T-752",
    now: 10_000,
  });
  assert.equal(first.action, "open_draft");
  assert.equal(first.claimed, true);

  // Repeat click before operator sends a message -> MUST open usable draft, NOT stay trapped idle
  const second = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_1",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 1000,
    now: 11_000,
  });
  assert.equal(second.action, "open_draft");
  assert.equal(second.claimed, false);
  assert.equal(second.replacementSessionId, null);

  // Operator sends first message -> replacement session is created and durably bound
  const bound = bindZaicodeSessionReplacement({
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    incidentId: first.incidentId!,
    replacementSessionId: "sess_replacement_1",
    now: 12_000,
  });
  assert.ok(bound);
  assert.equal(bound.sessionId, "sess_missing_1");
  assert.equal(bound.replacementSessionId, "sess_replacement_1");
  assert.equal(bound.saipenTicket, "T-752");

  // Repeat selection after binding (or after restart) navigates directly to existing replacement
  const third = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_1",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 1000,
    existingSessionIds: new Set(["sess_replacement_1"]),
    now: 13_000,
  });
  assert.equal(third.action, "open_replacement");
  assert.equal(third.claimed, false);
  assert.equal(third.replacementSessionId, "sess_replacement_1");

  // Direct lookup finds the same project's replacement and never leaks across projects
  const found = findZaicodeSessionReplacement({
    sessionId: "sess_missing_1",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
  });
  assert.equal(found?.replacementSessionId, "sess_replacement_1");
  const wrongProject = findZaicodeSessionReplacement({
    sessionId: "sess_missing_1",
    workspacePath: "V:/Projects/Beta",
    workspaceIdentity: "ws-beta",
  });
  assert.equal(wrongProject, null);

  // Second new chat in the same project does NOT hijack the already-bound lineage
  const unrelated = bindZaicodeSessionReplacement({
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    incidentId: "inc-unrelated",
    replacementSessionId: "sess_unrelated_2",
    now: 14_000,
  });
  assert.equal(unrelated, null);
  assert.equal(
    readZaicodeSessionFreshChatClaims()["sess_missing_1:1000"]?.replacementSessionId,
    "sess_replacement_1",
  );
});

test("T-752 E2: if a previously bound replacement disappears, navigation falls back cleanly to draft and re-arms lineage", () => {
  clearAllZaicodeSessionFreshChatClaims();

  const first = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_2",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 2000,
  });
  bindZaicodeSessionReplacement({
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    incidentId: first.incidentId!,
    replacementSessionId: "sess_gone_replacement",
  });

  // Replacement is no longer present in existingSessionIds
  const nav = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_2",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 2000,
    existingSessionIds: new Set(["sess_other"]),
  });
  assert.equal(nav.action, "open_draft");

  // Next created session binds cleanly as the new replacement
  const rebound = bindZaicodeSessionReplacement({
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    incidentId: nav.incidentId!,
    replacementSessionId: "sess_fresh_replacement_2",
  });
  assert.equal(rebound?.replacementSessionId, "sess_fresh_replacement_2");
});

test("T-755 E4: two missing sessions in one project are independent incidents and never cross-bind", () => {
  clearAllZaicodeSessionFreshChatClaims();
  const a = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_a",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 3000,
    now: 20_000,
  });
  const b = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_b",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 3001,
    now: 20_001,
  });
  assert.equal(a.action, "open_draft");
  assert.equal(b.action, "open_draft");
  assert.notEqual(a.incidentId, b.incidentId);

  // Each incident binds only its own replacement. Passing A's token with B's
  // session would bind A (the token is the authority); passing no token never
  // binds anything.
  const boundA = bindZaicodeSessionReplacement({
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    incidentId: a.incidentId!,
    replacementSessionId: "sess_a_replacement",
  });
  assert.equal(boundA?.sessionId, "sess_missing_a");
  assert.equal(boundA?.replacementSessionId, "sess_a_replacement");
  const boundB = bindZaicodeSessionReplacement({
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    incidentId: b.incidentId!,
    replacementSessionId: "sess_b_replacement",
  });
  assert.equal(boundB?.sessionId, "sess_missing_b");
  assert.equal(boundB?.replacementSessionId, "sess_b_replacement");

  // An untargeted creation cannot take either already-bound incident.
  assert.equal(
    bindZaicodeSessionReplacement({
      workspacePath: "V:/Projects/Alpha",
      workspaceIdentity: "ws-alpha",
      incidentId: "",
      replacementSessionId: "sess_unrelated_probe",
    }),
    null,
  );
  assert.equal(
    bindZaicodeSessionReplacement({
      workspacePath: "V:/Projects/Alpha",
      workspaceIdentity: "ws-alpha",
      incidentId: a.incidentId!,
      replacementSessionId: "sess_second_a_replacement",
    }),
    null,
    "one incident mints one replacement; the consumed pending entry cannot bind again",
  );
  const claims = readZaicodeSessionFreshChatClaims();
  assert.equal(claims["sess_missing_a:3000"]?.replacementSessionId, "sess_a_replacement");
  assert.equal(claims["sess_missing_b:3001"]?.replacementSessionId, "sess_b_replacement");
});

test("T-755 E5: an unrelated newly created conversation cannot bind without the incident token", () => {
  clearAllZaicodeSessionFreshChatClaims();
  const claim = resolveZaicodeSessionFallbackNavigation({
    sessionId: "sess_missing_token",
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    observedUpdatedAt: 4000,
  });
  assert.equal(claim.action, "open_draft");
  const hijack = bindZaicodeSessionReplacement({
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    incidentId: "inc-some-other-draft",
    replacementSessionId: "sess_operator_new_chat",
  });
  assert.equal(hijack, null);
  assert.equal(
    readZaicodeSessionFreshChatClaims()["sess_missing_token:4000"]?.replacementSessionId ?? null,
    null,
  );
});

test("T-752 F1: reconcileDirectorAfterSessionReplacement rebinds active Director but NEVER resumes STOPPED/PAUSED or hijacks sibling", async () => {
  const calls: Array<{
    autopilotId: string;
    workspaceKey: string;
    candidateSessionId: string;
    reason: string;
    priorSessionInactive?: boolean;
  }> = [];

  const autopilots = {
    async list() {
      return [
        {
          autopilotId: "camp-active",
          state: "RUNNING",
          directorConfig: { enabled: true },
          missionPolicy: { revokedAt: null },
          projects: [
            {
              workspaceKey: "ws-alpha",
              workspacePath: "V:/Projects/Alpha",
              state: "WAITING_EXECUTOR",
              autopilotEnabled: true,
              lastExecutorSessionId: "sess_missing_1",
            },
          ],
        },
        {
          autopilotId: "camp-stopped",
          state: "STOPPED",
          directorConfig: { enabled: true },
          missionPolicy: { revokedAt: null },
          projects: [
            {
              workspaceKey: "ws-alpha",
              workspacePath: "V:/Projects/Alpha",
              state: "STOPPED",
              autopilotEnabled: true,
              lastExecutorSessionId: "sess_missing_1",
            },
          ],
        },
        {
          autopilotId: "camp-other-live",
          state: "RUNNING",
          directorConfig: { enabled: true },
          missionPolicy: { revokedAt: null },
          projects: [
            {
              workspaceKey: "ws-alpha",
              workspacePath: "V:/Projects/Alpha",
              state: "RUNNING",
              autopilotEnabled: true,
              lastExecutorSessionId: "sess_different_live_executor",
            },
          ],
        },
      ];
    },
    async reconcileExecutorSession(input: any) {
      calls.push(input);
      return { bound: true };
    },
  };

  const result = await reconcileDirectorAfterSessionReplacement({
    autopilots,
    workspacePath: "V:/Projects/Alpha",
    workspaceIdentity: "ws-alpha",
    originalSessionId: "sess_missing_1",
    replacementSessionId: "sess_replacement_1",
  });

  assert.deepEqual(result.reconciledCampaignIds, ["camp-active"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.autopilotId, "camp-active");
  assert.equal(calls[0]!.candidateSessionId, "sess_replacement_1");
  assert.equal(calls[0]!.reason, "session_replaced");
  assert.equal(calls[0]!.priorSessionInactive, true);
});

test("T-752 E3: SessionPane never leaves a repeat confirmed-missing click trapped on an idle pane", () => {
  const pane = readFileSync(join(import.meta.dirname, "../src/v4/SessionPane.tsx"), "utf8");
  assert.ok(pane.includes("resolveZaicodeSessionFallbackNavigation"));
  assert.ok(pane.includes('claim.action === "open_replacement"'));
  assert.ok(pane.includes("onSelectReplacementSession"));
  assert.equal(pane.includes("keeping this pane idle"), false);
});
