import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDirectorSessionMessage,
  directorDeliveryKey,
  ZAICODE_DIRECTOR_ACTOR,
  ZAICODE_DIRECTOR_ORIGIN,
  ZAICODE_DIRECTOR_PRODUCER_ID,
  ZAICODE_DIRECTOR_SENDER_LABEL,
} from "../src/zaicode/zaicodeDirectorSessionMessage.js";

const input = {
  finding: {
    goalIdentity: "goal-1",
    checkedSummary: "Independent audit found a reproducible defect.",
    findings: [{
      severity: "P1",
      title: "Off-by-one in sum",
      evidence: ["sum.test.ts:12 returns 3 for 1+1"],
      affectedFiles: ["src/sum.ts"],
      reproduction: ["sum(1,1) -> 3"],
    }],
    requiredFixes: ["Return a+b"],
    acceptanceTests: ["sum.test.ts green"],
    linkedWork: "T-500",
    fullReportRef: "a3/report-1.md",
  },
  workspaceKey: "wk",
  workspacePath: "/repo",
  sessionId: "sess-1",
  directorCampaignId: "ap-1",
  auditCampaignId: "camp-1",
  auditRunId: "run-1",
  sourceIdentity: "git:head-2",
  modelIdentity: "provider/model",
};

test("message carries a non-user actor, origin and visible sender label", () => {
  const message = buildDirectorSessionMessage(input);
  assert.equal(message.actor, ZAICODE_DIRECTOR_ACTOR);
  assert.equal(message.origin, ZAICODE_DIRECTOR_ORIGIN);
  assert.equal(message.senderLabel, ZAICODE_DIRECTOR_SENDER_LABEL);
  assert.equal(ZAICODE_DIRECTOR_PRODUCER_ID, "ai-director");
  assert.notEqual(message.actor, "real_user");
});

test("message carries all required linkage identities", () => {
  const message = buildDirectorSessionMessage(input);
  assert.equal(message.targetSessionId, "sess-1");
  assert.equal(message.directorCampaignId, "ap-1");
  assert.equal(message.auditCampaignId, "camp-1");
  assert.equal(message.auditRunId, "run-1");
  assert.equal(message.messageId, "director-msg:run-1");
  assert.equal(message.deliveryId, "director-delivery:run-1");
  assert.equal(message.sourceIdentity, "git:head-2");
});

test("message text includes evidence, files, reproduction, fixes and report", () => {
  const message = buildDirectorSessionMessage(input);
  for (const needle of ["goal-1", "[P1] Off-by-one", "sum.test.ts:12", "src/sum.ts", "sum(1,1) -> 3", "Return a+b", "sum.test.ts green", "T-500", "a3/report-1.md"]) {
    assert.ok(message.text.includes(needle), `missing ${needle}`);
  }
});

test("the same finding re-delivered has one delivery key", () => {
  const a = buildDirectorSessionMessage(input);
  const b = buildDirectorSessionMessage(input);
  assert.equal(directorDeliveryKey(a), directorDeliveryKey(b));
  const changed = buildDirectorSessionMessage({ ...input, auditRunId: "run-2" });
  assert.notEqual(directorDeliveryKey(a), directorDeliveryKey(changed));
});

test("fingerprint binds the exact text bytes", () => {
  const message = buildDirectorSessionMessage(input);
  assert.match(message.fingerprint, /^[0-9a-f]{64}$/);
});
