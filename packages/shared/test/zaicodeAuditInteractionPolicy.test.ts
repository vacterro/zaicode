import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_ASK_USER_QUESTION_TOOL_NAME,
  ZAICODE_AUDIT_DISALLOWED_TOOLS,
  isZaicodeAuditJob,
  withZaicodAuditToolPolicy,
} from "../src/zaicode-audit-interaction-policy.js";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  ZAICODE_AUDIT_ROLE_CONTRACT,
  buildZaicodeQuick3WavePrompt,
} from "../src/zaicode-audit-quick3.js";

/**
 * The audit-scoped AskUserQuestion ban, and the prompt contract that explains
 * it. Two separate guarantees, deliberately tested apart:
 *
 *   - the BAN is decided from trusted job metadata, so it cannot be dodged by
 *     wording and cannot leak into ordinary chat;
 *   - the CONTRACT is stated once and inherited by every wave prompt, so the
 *     model is told why the tool it lacks is not a loss.
 */

const AUDIT = { campaignId: "camp-1", waveId: "core", attempt: 1 };

test("the ban is derived from audit metadata, not from any prompt text", () => {
  // SAIHANDOFF-5 §5: a routine audit wave must not stop at an implementation
  // plan approval, so neither plan-mode tool is offered to an audit job.
  assert.deepEqual(ZAICODE_AUDIT_DISALLOWED_TOOLS, [
    ZAICODE_ASK_USER_QUESTION_TOOL_NAME,
    "EnterPlanMode",
    "ExitPlanMode",
  ]);
  assert.equal(isZaicodeAuditJob(AUDIT), true);
  assert.deepEqual(withZaicodAuditToolPolicy({ auditMetadata: AUDIT, disallowedTools: undefined }), [
    ZAICODE_ASK_USER_QUESTION_TOOL_NAME,
    "EnterPlanMode",
    "ExitPlanMode",
  ]);
});

test("an audit job keeps its own denylist unioned with the audit ban", () => {
  assert.deepEqual(
    withZaicodAuditToolPolicy({ auditMetadata: AUDIT, disallowedTools: ["Bash"] }),
    ["Bash", ZAICODE_ASK_USER_QUESTION_TOOL_NAME, "EnterPlanMode", "ExitPlanMode"],
  );
});

test("an ordinary chat job keeps AskUserQuestion", () => {
  // TEST-08, at the decision point: nothing about a normal job is audit-shaped,
  // so the policy must return the caller's list untouched.
  assert.equal(isZaicodeAuditJob(null), false);
  assert.equal(isZaicodeAuditJob(undefined), false);
  assert.equal(withZaicodAuditToolPolicy({ auditMetadata: null, disallowedTools: undefined }), undefined);
  const own = ["SomeOtherTool"];
  assert.equal(withZaicodAuditToolPolicy({ auditMetadata: null, disallowedTools: own }), own);
  assert.equal(withZaicodAuditToolPolicy({ auditMetadata: null, disallowedTools: own })?.length, 1);
});

test("a job with only half the audit identity is not treated as an audit", () => {
  // A missing campaignId or waveId means the queue row is not one of Quick3's
  // dispatches. Fabricating an audit from a partial match would silently strip
  // a tool from an unrelated job.
  assert.equal(isZaicodeAuditJob({ campaignId: "camp-1" } as never), false);
  assert.equal(isZaicodeAuditJob({ waveId: "core" } as never), false);
  assert.equal(isZaicodeAuditJob({ campaignId: "", waveId: "" } as never), false);
});

test("the agent's own denylist is preserved and merged, not replaced", () => {
  const merged = withZaicodAuditToolPolicy({
    auditMetadata: AUDIT,
    disallowedTools: ["SomeOtherTool"],
  });
  assert.deepEqual(
    [...(merged ?? [])].sort(),
    ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "SomeOtherTool"].sort(),
  );
});

test("the ban is idempotent when the agent already forbids the tool", () => {
  const merged = withZaicodAuditToolPolicy({
    auditMetadata: AUDIT,
    disallowedTools: [ZAICODE_ASK_USER_QUESTION_TOOL_NAME],
  });
  assert.deepEqual(merged, [
    ZAICODE_ASK_USER_QUESTION_TOOL_NAME,
    "EnterPlanMode",
    "ExitPlanMode",
  ]);
});

test("the no-routine-question rule is stated once, in the role contract", () => {
  const contract = ZAICODE_AUDIT_ROLE_CONTRACT.join("\n");
  assert.match(contract, /never ask the operator whether to proceed/);
  assert.match(contract, /Completing the audit and writing its artifact IS your answer/);
  // The distinction the whole campaign turns on: a missing FACT is investigated,
  // a missing PERMISSION is still a real stop.
  assert.match(contract, /If a fact you need is missing, investigate/);
  assert.match(contract, /A genuine permission or security boundary is still enforced by the runtime/);
});

test("every wave prompt inherits the contract, and does not restate it", () => {
  for (const wave of ZAICODE_AUDIT_QUICK3_PROFILE.waves) {
    const prompt = buildZaicodeQuick3WavePrompt({
      waveId: wave.id,
      projectName: "Repo",
      projectPath: "/repo",
      sourceIdentity: "git:aaa:1111",
      runId: "run-1",
      reportFile: `/audits/${wave.id}.md`,
    });
    // Exactly one occurrence per contract line: a wave prompt that re-added its
    // own copy of the policy would show up here as a duplicate.
    for (const line of ZAICODE_AUDIT_ROLE_CONTRACT) {
      const occurrences = prompt.split(line).length - 1;
      assert.equal(occurrences, 1, `${wave.id} must contain the contract line once: ${line.slice(0, 40)}`);
    }
    assert.ok(prompt.includes("never ask the operator whether to proceed"), `${wave.id} prompt states the rule`);
  }
});

test("the read-only restriction survives alongside the new clause", () => {
  // TEST-10 at the prompt layer: removing operator questions must not read as
  // permission to act. The read-only contract is still the first line.
  assert.equal(
    ZAICODE_AUDIT_ROLE_CONTRACT[0],
    "You are a READ-ONLY auditor. You do not implement, repair, refactor or tidy anything.",
  );
});

test("T-686: an escalated iteration states its strategy, and an ordinary one stays plain", () => {
  const base = {
    waveId: "core",
    projectName: "Repo",
    projectPath: "/repo",
    sourceIdentity: "git:aaa:1111",
    reportFile: "/audits/core.md",
  };
  const escalated = buildZaicodeQuick3WavePrompt({
    ...base,
    strategyDirective: "ESCALATION LEVEL 2 -- CHALLENGE THE PREVIOUS REPAIR.",
  });
  assert.match(escalated, /## Escalation strategy for this iteration/);
  assert.match(escalated, /ESCALATION LEVEL 2/);

  const ordinary = buildZaicodeQuick3WavePrompt(base);
  assert.equal(ordinary.includes("## Escalation strategy"), false, "an ordinary wave carries no escalation section");
});

test("T-686 §10: a corrective attempt states the refusal and names the preserved artifact", () => {
  const prompt = buildZaicodeQuick3WavePrompt({
    waveId: "core",
    projectName: "Repo",
    projectPath: "/repo",
    sourceIdentity: "git:aaa:1111",
    reportFile: "/audits/core.md",
    repairReason: "the report has no CORE-1 finding and no NO VERIFIED CORE DEFECTS marker",
    rejectedReportFile: "rejected/1-core.md",
  });
  assert.match(prompt, /## This attempt corrects a rejected report/);
  assert.match(prompt, /no CORE-1 finding/);
  assert.match(prompt, /rejected\/1-core\.md/);
  assert.match(prompt, /A rejected report never counts as this wave's output/);
});

test("a re-dispatched wave says so, and a first dispatch says nothing", () => {
  const base = {
    waveId: "core",
    projectName: "Repo",
    projectPath: "/repo",
    sourceIdentity: "git:aaa:1111",
    runId: "run-1",
    reportFile: "/audits/core.md",
  };
  const first = buildZaicodeQuick3WavePrompt({ ...base, attempt: 1 });
  assert.ok(!first.includes("This is dispatch 2 of this wave"));

  const second = buildZaicodeQuick3WavePrompt({ ...base, attempt: 2 });
  assert.match(second, /## This is dispatch 2 of this wave/);
  assert.match(second, /A previous dispatch of AUDIT CORE ended without the report above existing/);
  // The recovery must not become a lighter wave: the gate is unchanged.
  assert.match(second, /STATUS: AUDIT_CORE: COMPLETE/);
  assert.match(second, /CORE_DONE_WHEN:/);
});

test("Director policy is appended without weakening the Quick3 output contract", () => {
  const prompt = buildZaicodeQuick3WavePrompt({
    waveId: "core",
    projectName: "Repo",
    projectPath: "/repo",
    sourceIdentity: "git:aaa:1111",
    runId: "run-1",
    reportFile: "/audits/core.md",
    directorPrompt: "IMMUTABLE DIRECTOR CONTRACT\nCustom project checks.",
  });
  assert.ok(prompt.includes("IMMUTABLE DIRECTOR CONTRACT"));
  assert.ok(prompt.includes("Custom project checks."));
  assert.match(prompt, /Quick3 role, this wave's scope and required report fields, identity echoes, exact report path, and validator remain binding/);
  assert.match(prompt, /STATUS: AUDIT_CORE: COMPLETE/);
  assert.match(prompt, /Write the report to this exact file/);
});
