import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateZaicodeQualityCompletion,
  requiredZaicodeQualityObligations,
  zcodeWorkspaceUpdateQualityPolicyParamsSchema,
} from "@zcode/shared";
import {
  resolveQualityPolicyForSession,
  updateQualityPolicy,
} from "../src/zcode-protocol/quality-policy.js";

/**
 * T-813: the host's REV setting rides the quality push as `independentReview`,
 * per project. OFF drops the obligations only an independent reviewer can meet,
 * so a QUALITY_MAX completion is not held open waiting for a reviewer the
 * operator switched off; ON (or unknown) keeps the T-650 contract unchanged.
 */

const WORKSPACE = {
  workspaceKey: "proj-key",
  workspacePath: "C:/proj",
  workspaceIdentity: "proj-key",
};

test("T813-B1: REV OFF drops only the independent obligations", () => {
  const off = requiredZaicodeQualityObligations("QUALITY_MAX", { independentReview: false });
  assert.equal(off.includes("independent_challenge"), false);
  assert.equal(off.includes("independent_final_acceptance"), false);
  assert.equal(off.includes("behavioral_verification"), true);
  assert.deepEqual(
    requiredZaicodeQualityObligations("QUALITY_MAX", { independentReview: true }),
    requiredZaicodeQualityObligations("QUALITY_MAX"),
  );
  const verdict = evaluateZaicodeQualityCompletion({
    level: "QUALITY_MAX",
    completed: off,
    independentReview: false,
  });
  assert.equal(verdict.complete, true);
  assert.equal(
    evaluateZaicodeQualityCompletion({ level: "QUALITY_MAX", completed: off }).complete,
    false,
    "with REV on the independent challenge is still owed",
  );
});

test("T813-B2: the push may carry REV alone, without a policy", () => {
  assert.equal(
    zcodeWorkspaceUpdateQualityPolicyParamsSchema.safeParse({
      workspace: WORKSPACE,
      policy: null,
      independentReview: false,
    }).success,
    true,
  );
});

test("T813-B3: the CLI resolves REV OFF per project, by path or by key", async () => {
  const context = {
    appRuntimePreferences: { qualityPolicy: null },
    logger: undefined,
  } as never;
  await updateQualityPolicy(context, { workspace: WORKSPACE, policy: null, independentReview: false });

  assert.equal(
    resolveQualityPolicyForSession(context, { workspacePath: "C:/proj" }).independentReview,
    false,
  );
  assert.equal(
    resolveQualityPolicyForSession(context, { projectID: "proj-key" }).independentReview,
    false,
  );
  assert.equal(
    resolveQualityPolicyForSession(context, { workspacePath: "C:/other" }).independentReview,
    undefined,
    "another project keeps its reviewer",
  );

  await updateQualityPolicy(context, { workspace: WORKSPACE, policy: null, independentReview: true });
  assert.equal(
    resolveQualityPolicyForSession(context, { workspacePath: "C:/proj" }).independentReview,
    undefined,
    "switching REV back on restores the default contract",
  );
});
