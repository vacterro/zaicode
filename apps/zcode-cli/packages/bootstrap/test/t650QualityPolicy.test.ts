import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_QUALITY_BUDGET_PRESETS_HOURS,
  ZAICODE_QUALITY_OBLIGATIONS,
  defaultZaicodeQualityLevelForTaskKind,
  deriveZaicodeQualityContinuationBudget,
  evaluateZaicodeQualityCompletion,
  parseZaicodePrivateSettingsQualitySnapshot,
  requiredZaicodeQualityObligations,
  resolveZaicodeQualityPolicy,
  zaicodeQualityPolicySnapshotSchema,
} from "@zcode/shared";
import { parseGoalCompletionVerificationText } from "@zcode/contracts";
import {
  resolveQualityPolicyForSession,
  updateQualityPolicy,
} from "../src/zcode-protocol/quality-policy.js";

/**
 * T-650: QUALITY MAX is a durable, machine-checkable policy. These cases pin
 * the product contract the campaign asked for: unsupported DONE is rejected,
 * a narrow green test cannot satisfy a broad requirement, simple questions stay
 * lightweight, and an authorized multi-day campaign is not cut off by the old
 * fixed continuation constant.
 */

const policy = zaicodeQualityPolicySnapshotSchema.parse({
  version: 1,
  global: { level: "BALANCED", budgetHours: 24 },
  projects: { proj: { level: "QUALITY_FIRST" } },
  sessions: { sess: { level: "QUALITY_MAX", budgetHours: 72 } },
  tasks: { task: { level: "FAST", budgetHours: 2 } },
});

test("T650-Q1: every level names the obligations it owes", () => {
  assert.deepEqual(requiredZaicodeQualityObligations("FAST"), ["implementation"]);
  assert.deepEqual(requiredZaicodeQualityObligations("BALANCED"), [
    "implementation",
    "behavioral_verification",
  ]);
  assert.deepEqual(
    [...requiredZaicodeQualityObligations("QUALITY_MAX")],
    [...ZAICODE_QUALITY_OBLIGATIONS],
  );
});

test("T650-Q2: an unsupported DONE is INCOMPLETE and names what is missing", () => {
  const verdict = evaluateZaicodeQualityCompletion({
    level: "QUALITY_MAX",
    completed: ["implementation"],
  });
  assert.equal(verdict.complete, false);
  assert.deepEqual(verdict.missing, [
    "original_requirements",
    "root_cause_research",
    "alternative_evaluation",
    "behavioral_verification",
    "independent_challenge",
    "refinement",
    "independent_final_acceptance",
  ]);
});

test("T650-Q3: a narrow green test cannot override a broad requirement", () => {
  const narrowGreen = evaluateZaicodeQualityCompletion({
    level: "QUALITY_FIRST",
    completed: ["implementation", "behavioral_verification"],
  });
  assert.equal(narrowGreen.complete, false);
  assert.deepEqual(narrowGreen.missing, ["original_requirements", "independent_challenge"]);

  const full = evaluateZaicodeQualityCompletion({
    level: "QUALITY_FIRST",
    completed: [
      "original_requirements",
      "implementation",
      "behavioral_verification",
      "independent_challenge",
    ],
  });
  assert.equal(full.complete, true);
});

test("T650-Q4: simple questions stay lightweight", () => {
  assert.equal(defaultZaicodeQualityLevelForTaskKind("question"), "FAST");
  assert.equal(defaultZaicodeQualityLevelForTaskKind("maintenance"), "BALANCED");
  assert.equal(defaultZaicodeQualityLevelForTaskKind("engineering"), "QUALITY_MAX");
  const verdict = evaluateZaicodeQualityCompletion({ level: "FAST", completed: ["implementation"] });
  assert.equal(verdict.complete, true, "no expensive obligation is imposed on a question");
});

test("T650-Q5: task > session > project > global > default, with an identity", () => {
  assert.deepEqual(
    resolveZaicodeQualityPolicy({ policy, projectKey: "proj", sessionId: "sess", taskKey: "task" }),
    { level: "FAST", budgetHours: 2, source: "task", policyVersion: 1 },
  );
  assert.deepEqual(
    resolveZaicodeQualityPolicy({ policy, projectKey: "proj", sessionId: "sess" }),
    { level: "QUALITY_MAX", budgetHours: 72, source: "session", policyVersion: 1 },
  );
  assert.deepEqual(resolveZaicodeQualityPolicy({ policy, projectKey: "proj" }), {
    level: "QUALITY_FIRST",
    budgetHours: 24,
    source: "project",
    policyVersion: 1,
  });
  assert.deepEqual(resolveZaicodeQualityPolicy({ policy }), {
    level: "BALANCED",
    budgetHours: 24,
    source: "global",
    policyVersion: 1,
  });
  assert.deepEqual(resolveZaicodeQualityPolicy({ policy: null, taskKey: "task" }), {
    level: "QUALITY_MAX",
    budgetHours: 72,
    source: "default",
    policyVersion: 1,
  });
  assert.deepEqual(resolveZaicodeQualityPolicy({ policy: null, taskKind: "question" }), {
    level: "FAST",
    budgetHours: 1,
    source: "default",
    policyVersion: 1,
  });
});

test("T650-Q6: a 72h campaign is not cut off by the fixed 20-continuation ceiling", () => {
  assert.deepEqual([...ZAICODE_QUALITY_BUDGET_PRESETS_HOURS], [12, 24, 72, 168]);
  const twelve = deriveZaicodeQualityContinuationBudget({ hours: 12 });
  const seventyTwo = deriveZaicodeQualityContinuationBudget({ hours: 72 });
  const week = deriveZaicodeQualityContinuationBudget({ hours: 168 });
  assert.ok(seventyTwo > 20, `72h allowance is ${seventyTwo}`);
  assert.ok(seventyTwo > twelve);
  assert.ok(week > seventyTwo);
  assert.equal(deriveZaicodeQualityContinuationBudget({ hours: 1 }), 20, "the old floor remains");
  assert.equal(
    deriveZaicodeQualityContinuationBudget({ hours: 72, explicitLimit: 21 }),
    21,
    "an explicit authorized limit still wins",
  );
});

test("T650-Q10: the verifier parser keeps an evidenced quality block", () => {
  const verdict = parseGoalCompletionVerificationText(
    JSON.stringify({
      passed: true,
      reason: "all obligations evidenced",
      nextAction: "",
      quality: {
        level: "QUALITY_MAX",
        obligations: [
          { id: "implementation", evidence: "src/queue.ts:1" },
          { id: "behavioral_verification", evidence: "bootstrap 367/367" },
        ],
      },
    }),
  );
  assert.equal(verdict.passed, true);
  assert.equal(verdict.quality?.level, "QUALITY_MAX");
  assert.equal(verdict.quality?.obligations.length, 2);

  const malformed = parseGoalCompletionVerificationText(
    JSON.stringify({
      passed: true,
      reason: "claim",
      quality: { level: "ULTRA", obligations: [{ id: "implementation", evidence: "x" }] },
    }),
  );
  assert.equal(malformed.quality, undefined, "an unknown level is dropped, not trusted");
});

test("T650-Q8: the durable settings document carries the quality policy", () => {
  const document = {
    version: 1,
    settings: {
      "zaicode-ui-prefs-v1": JSON.stringify({
        qualityPolicy: {
          version: 1,
          global: { level: "QUALITY_MAX", budgetHours: 72 },
          projects: {},
          sessions: {},
          tasks: {},
        },
      }),
    },
  };
  const snapshot = parseZaicodePrivateSettingsQualitySnapshot(document);
  assert.equal(snapshot?.global.level, "QUALITY_MAX");
  assert.equal(parseZaicodePrivateSettingsQualitySnapshot({ settings: {} }), null);
  assert.equal(
    parseZaicodePrivateSettingsQualitySnapshot({
      settings: { "zaicode-ui-prefs-v1": JSON.stringify({ qualityPolicy: { version: 2 } }) },
    }),
    null,
    "an unknown version is refused, not guessed",
  );
});

test("T650-Q9: the CLI stores the host mirror and resolves the effective identity", async () => {
  const context = {
    appRuntimePreferences: { qualityPolicy: null },
    logger: undefined,
  } as never;
  await updateQualityPolicy(context, {
    workspace: {
      workspaceKey: "local",
      workspacePath: "C:/workspace",
      workspaceIdentity: "local",
    },
    policy: {
      version: 1,
      global: { level: "BALANCED", budgetHours: 12 },
      projects: { proj: { level: "QUALITY_FIRST" } },
      sessions: { sess: { level: "QUALITY_MAX", budgetHours: 72 } },
      tasks: { task: { level: "FAST" } },
    },
  });
  assert.deepEqual(
    resolveQualityPolicyForSession(context, {
      projectID: "proj",
      sessionID: "sess",
      taskKey: "task",
    }),
    { level: "FAST", budgetHours: 12, source: "task", policyVersion: 1 },
  );
  assert.deepEqual(
    resolveQualityPolicyForSession(context, { projectID: "proj", sessionID: "sess" }),
    { level: "QUALITY_MAX", budgetHours: 72, source: "session", policyVersion: 1 },
  );
  assert.deepEqual(resolveQualityPolicyForSession(context, { projectID: "proj" }), {
    level: "QUALITY_FIRST",
    budgetHours: 12,
    source: "project",
    policyVersion: 1,
  });
});

test("T650-Q7: the snapshot refuses an unknown level", () => {
  assert.equal(
    zaicodeQualityPolicySnapshotSchema.safeParse({
      version: 1,
      global: { level: "ULTRA_MAX" },
      projects: {},
      sessions: {},
      tasks: {},
    }).success,
    false,
  );
});
