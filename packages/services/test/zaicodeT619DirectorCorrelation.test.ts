import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeMessageWithParts } from "@zcode/shared";
import {
  correlateSessionMessagesForRounds,
  type DirectorFeedbackRoundRef,
} from "../src/zaicode/zaicodeDirectorConversations.js";

function userMessage(input: {
  id: string;
  turnId: string;
  at: string;
  text: string;
  provenance?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}): ZCodeMessageWithParts {
  return {
    info: {
      role: "user",
      messageId: input.id,
      id: input.id,
      turnId: input.turnId,
      time: { created: Date.parse(input.at) },
      inputProvenance: input.provenance,
      metadata: input.metadata,
    },
    parts: [{ type: "text", text: input.text }],
  } as unknown as ZCodeMessageWithParts;
}

function assistantMessage(input: {
  id: string;
  turnId: string;
  parentId?: string;
  at: string;
  text: string;
}): ZCodeMessageWithParts {
  return {
    info: {
      role: "assistant",
      messageId: input.id,
      id: input.id,
      turnId: input.turnId,
      parentId: input.parentId,
      time: { created: Date.parse(input.at) },
      model: { providerId: "provider", modelId: "executor" },
    },
    parts: [{ type: "text", text: input.text }],
  } as unknown as ZCodeMessageWithParts;
}

function round(input: {
  id: string;
  at: string;
  handoff: string;
  command: string;
  pending: string;
}): DirectorFeedbackRoundRef {
  return {
    directorCampaignId: "campaign-1",
    auditCampaignId: "audit-1",
    auditRunId: "run-1",
    handoffArtifactId: input.handoff,
    handoffDigest: `digest-${input.id}`,
    directorFeedbackId: input.id,
    deliveryId: `delivery-${input.id}`,
    hostCommandId: input.command,
    pendingInputId: input.pending,
    sessionId: "sess-1",
    goalGeneration: "goal-1",
    sourceIdentity: "git:head-1",
    workId: "T-619",
    workspaceKey: "wk-1",
    workspacePath: "V:\\project",
    at: input.at,
  };
}

const rounds = [
  round({ id: "feedback-1", at: "2026-11-24T10:00:00Z", handoff: "handoff-1", command: "cmd-1", pending: "pending-1" }),
  round({ id: "feedback-2", at: "2026-11-24T11:00:00Z", handoff: "handoff-2", command: "cmd-2", pending: "pending-2" }),
];

test("R11/D3-D5: two Director rounds keep distinct identities; human turns and unlinked replies are never mislabeled", () => {
  const messages = [
    userMessage({
      id: "msg-feedback-1",
      turnId: "turn-1",
      at: "2026-11-24T10:01:00Z",
      text: "AI Director · Independent Audit -- round 1",
      provenance: { origin: "agent_runtime", source: "background_automation", producerId: "ai-director" },
      metadata: { commandId: "cmd-1", deliveryId: "delivery-feedback-1", handoffArtifactId: "handoff-1" },
    }),
    assistantMessage({ id: "msg-reply-1", turnId: "turn-1", parentId: "msg-feedback-1", at: "2026-11-24T10:05:00Z", text: "executor reply round 1" }),
    userMessage({
      id: "msg-human",
      turnId: "turn-human",
      at: "2026-11-24T10:30:00Z",
      text: "AI Director · Independent Audit -- this is a human writing about the Director",
      provenance: { origin: "real_user", source: "operator_ingress", humanAuthored: true },
    }),
    assistantMessage({ id: "msg-reply-human", turnId: "turn-human", parentId: "msg-human", at: "2026-11-24T10:31:00Z", text: "reply to human" }),
    userMessage({
      id: "msg-feedback-2",
      turnId: "turn-2",
      at: "2026-11-24T11:01:00Z",
      text: "AI Director · Independent Audit -- round 2",
      provenance: { origin: "agent_runtime", source: "background_automation", producerId: "ai-director" },
      metadata: { commandId: "cmd-2", deliveryId: "delivery-feedback-2", handoffArtifactId: "handoff-2" },
    }),
    assistantMessage({ id: "msg-reply-2", turnId: "turn-2", parentId: "msg-feedback-2", at: "2026-11-24T11:05:00Z", text: "executor reply round 2" }),
    assistantMessage({ id: "msg-stray", turnId: "turn-stray", at: "2026-11-24T11:10:00Z", text: "late unrelated assistant message" }),
  ];

  const items = correlateSessionMessagesForRounds(messages, rounds);

  const committed = items.filter((item) => item.kind === "MODEL_INPUT_COMMITTED");
  assert.equal(committed.length, 2);
  assert.deepEqual(
    committed.map((item) => item.directorFeedbackId),
    ["feedback-1", "feedback-2"],
    "each round has its own committed-input identity",
  );
  assert.deepEqual(
    committed.map((item) => item.hostCommandId),
    ["cmd-1", "cmd-2"],
  );

  const replies = items.filter((item) => item.kind === "EXECUTOR_REPLIED");
  assert.equal(replies.length, 2);
  assert.deepEqual(
    replies.map((item) => item.directorFeedbackId),
    ["feedback-1", "feedback-2"],
    "each reply links to the turn that produced it, not the first round in the session",
  );
  assert.deepEqual(
    replies.map((item) => item.executorResponseId),
    ["msg-reply-1", "msg-reply-2"],
  );
  assert.ok(items.every((item) => item.correlationStatus === "AUTHORITATIVE" || item.kind === "UNLINKED_RESPONSE"));

  const humanTurnItems = items.filter(
    (item) => item.body.includes("this is a human writing") || item.body === "reply to human",
  );
  assert.equal(humanTurnItems.length, 0, "unrelated human conversation is never labeled as Director feedback or response");

  const unlinked = items.filter((item) => item.kind === "UNLINKED_RESPONSE");
  assert.equal(unlinked.length, 1);
  assert.equal(unlinked[0]!.directorFeedbackId, null);
  assert.equal(unlinked[0]!.hostCommandId, null);
  assert.equal(unlinked[0]!.sourceIdentity, null);
  assert.equal(unlinked[0]!.correlationStatus, "UNLINKED_RESPONSE");
});

// T-620 §6 RED: with the first round's message out of the transcript window, a
// second Director message that carries NO identity must not be paired with the
// remaining round by order.
test("T-620: a Director message without identity is never paired chronologically", () => {
  const messages = [
    userMessage({
      id: "msg-feedback-2-noids",
      turnId: "turn-2",
      at: "2026-11-24T11:01:00Z",
      text: "AI Director · Independent Audit -- round 2",
      provenance: { origin: "agent_runtime", source: "background_automation", producerId: "ai-director" },
    }),
    assistantMessage({
      id: "msg-reply-2-noids",
      turnId: "turn-2",
      parentId: "msg-feedback-2-noids",
      at: "2026-11-24T11:05:00Z",
      text: "executor reply round 2",
    }),
  ];

  const items = correlateSessionMessagesForRounds(messages, rounds);

  assert.equal(
    items.filter((item) => item.kind === "MODEL_INPUT_COMMITTED").length,
    0,
    "no false MODEL_INPUT_COMMITTED for an unidentified Director message",
  );
  assert.equal(
    items.filter((item) => item.kind === "EXECUTOR_REPLIED").length,
    0,
    "no false EXECUTOR_REPLIED inherited from an unidentified input",
  );
  const uncertain = items.filter((item) => item.correlationStatus === "UNCONFIRMED");
  assert.equal(uncertain.length, 1, "the uncertainty is reported, not hidden");
  assert.equal(uncertain[0]!.kind, "CORRELATION_UNCONFIRMED");
  assert.equal(uncertain[0]!.directorFeedbackId, null);
  assert.equal(uncertain[0]!.handoffArtifactId, null);
});

// T-620 §6 RED: identifiers that point at different rounds must fail closed.
test("T-620: conflicting round identifiers fail closed instead of taking the first hit", () => {
  const messages = [
    userMessage({
      id: "msg-conflict",
      turnId: "turn-conflict",
      at: "2026-11-24T11:02:00Z",
      text: "AI Director · Independent Audit -- conflicting ids",
      provenance: { origin: "agent_runtime", source: "background_automation", producerId: "ai-director" },
      metadata: { commandId: "cmd-1", handoffArtifactId: "handoff-2" },
    }),
    assistantMessage({
      id: "msg-conflict-reply",
      turnId: "turn-conflict",
      parentId: "msg-conflict",
      at: "2026-11-24T11:04:00Z",
      text: "executor reply to the conflicting message",
    }),
  ];

  const items = correlateSessionMessagesForRounds(messages, rounds);

  assert.equal(items.filter((item) => item.kind === "MODEL_INPUT_COMMITTED").length, 0);
  assert.equal(items.filter((item) => item.kind === "EXECUTOR_REPLIED").length, 0);
  const conflicts = items.filter((item) => item.kind === "CORRELATION_CONFLICT");
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.correlationStatus, "UNCONFIRMED");
  assert.match(conflicts[0]!.summary, /feedback-1/);
  assert.match(conflicts[0]!.summary, /feedback-2/);
});
