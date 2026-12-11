import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeSessionStateSnapshot } from "@zcode/shared";
import type { ZCodeTaskTarget } from "@zcode/services";
import {
  collectQ7CaptureProvenance,
  formatSessionDriftEvidence,
} from "../src/zaicode/zaicodeSessionDriftFormat.js";

const stamp = 1_791_500_000_000;
const target = {
  sessionId: "S-1",
  workspacePath: "/project",
  workspaceIdentity: "workspace-A",
} as unknown as ZCodeTaskTarget;

function snapshot(parts: unknown[] = []): ZCodeSessionStateSnapshot {
  return {
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId: "S-1",
      workspace: { workspacePath: "/project", workspaceKey: "workspace-A", workspaceIdentity: "workspace-A" },
      title: "capture under test",
      createdAt: stamp,
      updatedAt: stamp,
      mode: "yolo",
      status: "running",
      sessionKind: "main",
    },
    runtime: { eventSeq: 1, stateRevision: 1, pendingRequestIds: [] },
    settings: {},
    projection: {},
    messages: [
      {
        info: {
          messageId: "M-1",
          sessionId: "S-1",
          role: "user",
          time: { created: stamp },
          agent: "fixture",
        },
        parts,
      },
    ],
  } as unknown as ZCodeSessionStateSnapshot;
}

function evidence(source: ZCodeSessionStateSnapshot): string {
  return formatSessionDriftEvidence({
    snapshot: source,
    target,
    requestedAt: stamp,
    capturedAt: stamp,
    context: [],
  });
}

const REQUIRED_FIELDS = [
  "goalVerifierContractVersion",
  "verifierInputProvenance",
  "boardLogHashesAndBoundary",
  "continuationDecisionReason",
  "responseAdmissionState",
  "sourceExecutableParity",
  "cancellationInitiator",
  "childSessionReferences",
] as const;

test("T-287: capture names every Q7 field, exposing what exists and marking the rest unavailable", () => {
  const fields = collectQ7CaptureProvenance(snapshot());
  const byName = new Map(fields.map((field) => [field.field, field]));
  for (const name of REQUIRED_FIELDS) {
    const field = byName.get(name);
    assert.ok(field, `missing Q7 field ${name}`);
    assert.ok(["EXPOSED", "UNAVAILABLE"].includes(field.state), `${name} needs a real state`);
    assert.ok(field.detail.length > 0, `${name} needs an explicit value or unavailability reason`);
    assert.ok(field.detail.length <= 240, `${name} detail must stay bounded`);
  }
});

test("T-287: the verifier receipt reaches the capture with rule version and record hashes", () => {
  const receipt = {
    ruleVersion: "zcode.saipen-goal-evidence/1",
    projectIdentity: "project-A",
    goal: { id: "G-1", objectiveDigest: "abc" },
    protocolVersion: "8.1.0",
    authority: "saipen_projection",
    projection: { phase: "DONE", claimedTicket: null, topWorkableTicket: null, closureComplete: true },
    board: {
      path: ".saipen/BOARD.md",
      hash: "board-hash",
      revision: "head",
      done: 1,
      actionable: 0,
      blocked: 0,
      blockedIds: [],
    },
    log: { path: ".saipen/LOG.md", hash: "log-hash", boundary: "E-1" },
    evidenceLocations: [],
    disposition: "complete",
    reason: "board clear",
  };
  const parts = [
    {
      partId: "P-1",
      messageId: "M-1",
      sessionId: "S-1",
      type: "timeline",
      timelineType: "goal_verification",
      display: "separator",
      verification: { passed: true, reason: "board clear", evidence: receipt },
    },
  ];
  const text = evidence(snapshot(parts));
  assert.match(text, /## Q7 provenance coverage/);
  assert.ok(text.includes("zcode.saipen-goal-evidence/1"), "rule version must be in the capture");
  assert.ok(text.includes("board-hash"), "board hash must be in the capture");
  assert.ok(text.includes("log-hash"), "log hash must be in the capture");
  assert.ok(text.includes("E-1"), "event boundary must be in the capture");
  const fields = collectQ7CaptureProvenance(snapshot(parts));
  for (const name of ["goalVerifierContractVersion", "boardLogHashesAndBoundary"] as const) {
    assert.equal(fields.find((field) => field.field === name)?.state, "EXPOSED", `${name} should be exposed`);
  }
});

test("T-287: continuation provenance is exposed but the decision reason is named unavailable when absent", () => {
  const parts = [
    {
      partId: "P-2",
      messageId: "M-1",
      sessionId: "S-1",
      type: "text",
      text: "continuation",
    },
  ];
  const source = snapshot(parts);
  source.messages[0].info = {
    ...source.messages[0].info,
    semantics: { origin: "agent_runtime", kind: "goal_continuation", source: "goal_autocontinuation" },
  } as never;
  const fields = collectQ7CaptureProvenance(source);
  const reason = fields.find((field) => field.field === "continuationDecisionReason");
  assert.ok(reason);
  assert.match(reason.detail, /goal_autocontinuation/);
  assert.match(reason.detail, /UNAVAILABLE|not persisted/i);
  assert.match(evidence(source), /## Q7 provenance coverage/);
});

test("T-287: a cancellation initiator recorded on a message is exposed with its source", () => {
  const source = snapshot();
  source.messages[0].info = {
    ...source.messages[0].info,
    metadata: { cancellationInitiator: "user" },
  } as never;
  const fields = collectQ7CaptureProvenance(source);
  const initiator = fields.find((field) => field.field === "cancellationInitiator");
  assert.equal(initiator?.state, "EXPOSED");
  assert.match(initiator?.detail ?? "", /user/);
});
