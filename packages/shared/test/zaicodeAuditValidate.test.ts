import assert from "node:assert/strict";
import test from "node:test";
import { validateZaicodeAuditArtifact } from "../src/zaicode-audit-validate.js";

/**
 * T-429 / TEST-11 and TEST-17: a wave advances on a validated artifact, never
 * on prose.
 *
 * The operator's incident was a model that finished inspecting and then asked
 * "Proceed?" instead of writing anything. The failure mode this file guards
 * against is the opposite mistake: treating a confident sentence, a plan, or a
 * half-written report as completion. Every rejection below is a shape the model
 * can actually produce, and each one must stop the wave rather than advance it.
 */

const RUN_ID = "run-0f3f8b9e-6a4e-4b1c-9d3a-2d5f6e7a8b90";
const PROJECT = "T429Fixture";

const base = {
  projectName: PROJECT,
  runId: RUN_ID,
  waveId: "core",
};

function report(extra: string[] = []): string {
  return [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: inspected the shipped sources and verified no core defect with evidence.",
    "",
    "NO VERIFIED CORE DEFECTS.",
    ...extra,
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
}

test("a well-formed no-findings report validates", () => {
  const verdict = validateZaicodeAuditArtifact(report(), base);
  assert.equal(verdict.valid, true, verdict.detail);
});

test("a model sentence announcing the audit is not an artifact", () => {
  // The exact incident: the auditor said it was done and asked to proceed.
  const prose = [
    "Audit core inspection complete. Proceed?",
    "1. Finish audit and output report",
    "2. Review findings again",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(prose, base);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "missing-terminal-line");
});

test("a plan describing how the audit would be done is rejected by name", () => {
  const plan = [
    `# ${PROJECT} -- core audit`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: about to inspect.",
    "Here's how I would audit the core: read the services, then check queue state.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(plan, base);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "plan-shaped", "the operator is told which failure it was");
});

test("the terminal line must be the last thing in the report", () => {
  const trailing = `${report()}\nOne more note after the terminal line.`;
  const verdict = validateZaicodeAuditArtifact(trailing, base);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "terminal-line-not-last");
});

test("a report for another run does not advance this one", () => {
  const foreign = report().replaceAll(RUN_ID, "run-someone-else");
  const verdict = validateZaicodeAuditArtifact(foreign, base);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "wrong-run");
});

test("a missing file is a distinct, honest rejection -- not an empty report", () => {
  const verdict = validateZaicodeAuditArtifact(report(), { ...base, artifactExists: false });
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "artifact-missing");
  assert.match(verdict.detail, /not on disk/);
});

test("silence is not completion", () => {
  const verdict = validateZaicodeAuditArtifact("   \n\n  ", base);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "empty");
});

test("the second wave must chain to the core artifact hash", () => {
  const second = [
    `# ${PROJECT} -- second audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "SECOND_WAVE_DONE_WHEN: checked lifecycle, cancellation and retry paths.",
    "",
    "NO NEW VERIFIED SECOND-WAVE DEFECTS.",
    "",
    "STATUS: SECOND_WAVE: COMPLETE",
  ].join("\n");

  const noChain = validateZaicodeAuditArtifact(second, { ...base, waveId: "second" });
  assert.equal(noChain.valid, false);
  assert.equal(noChain.reason, "wrong-predecessor");

  const hash = "a".repeat(64);
  const chained = validateZaicodeAuditArtifact(`${second}\n${hash}\n`, {
    ...base,
    waveId: "second",
    predecessorSha256: hash,
  });
  assert.equal(chained.reason, "terminal-line-not-last", "the hash must arrive before the terminal line");

  const correct = chained.valid
    ? chained
    : validateZaicodeAuditArtifact(
        second.replace("\nSTATUS: SECOND_WAVE: COMPLETE", `\nPredecessor artifact sha256: ${hash}\n\nSTATUS: SECOND_WAVE: COMPLETE`),
        { ...base, waveId: "second", predecessorSha256: hash },
      );
  assert.equal(correct.valid, true, correct.detail);
  assert.equal(correct.nextWaveId, "performance", "a validated second wave names the next wave itself");
});

test("validating the final wave reports that no wave follows", () => {
  const performance = [
    `# ${PROJECT} -- performance audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    `Predecessor artifact sha256: ${"b".repeat(64)}`,
    "",
    "PERFORMANCE_DONE_WHEN: measured startup I/O and unbounded queues.",
    "",
    "NO MATERIAL PERFORMANCE/STABILITY FINDINGS.",
    "",
    "STATUS: PERFORMANCE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(performance, {
    ...base,
    waveId: "performance",
    predecessorSha256: "b".repeat(64),
  });
  assert.equal(verdict.valid, true, verdict.detail);
  assert.equal(verdict.nextWaveId, null);
});
