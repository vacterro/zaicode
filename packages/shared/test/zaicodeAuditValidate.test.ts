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

test("a prior-finding disposition bullet is not a new finding ticket (live-wave incident)", () => {
  // The exact live incident: the second wave disposed prior findings as
  // `- W2-1 -> CONFIRMED_FIXED ...` bullets AND said the no-findings marker.
  // parseTickets counted the bullets as tickets, the batch recorded
  // findings: 2, and a CLEAN audit became a corrective handoff round whose
  // only content was `[UNSPECIFIED]`, parking the campaign in
  // WAITING_EXECUTOR forever.
  const hash = "c".repeat(64);
  const clean = [
    `# ${PROJECT} -- second audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    `Predecessor artifact sha256: ${hash}`,
    "",
    "SECOND_WAVE_DONE_WHEN: re-verified prior findings with dispositions.",
    "",
    "## Re-verification of prior findings",
    "",
    "- CORE-1 → CONFIRMED_FIXED (subject to the identity limitation below).",
    "- CORE-2 → CONFIRMED_FIXED. Same basis as CORE-1.",
    "- W2-1 → NO_REMAINING_OBJECTIVE_DEFECT on current evidence (subject to the unspecified-text limitation).",
    "- W2-2 → NO_REMAINING_OBJECTIVE_DEFECT on current evidence (subject to the unspecified-text limitation).",
    "",
    "## Findings",
    "",
    "NO NEW VERIFIED SECOND-WAVE DEFECTS.",
    "",
    "STATUS: SECOND_WAVE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(clean, {
    ...base,
    waveId: "second",
    predecessorSha256: hash,
  });
  assert.equal(verdict.valid, true, verdict.detail);
  assert.deepEqual(verdict.tickets, [], "disposition bullets are not new findings");
  assert.deepEqual(verdict.parsedFindings, []);
});

test("a STILL_REPRODUCIBLE disposition bullet stays a summary, a re-filed finding still counts", () => {
  const hash = "d".repeat(64);
  const refiling = [
    `# ${PROJECT} -- second audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    `Predecessor artifact sha256: ${hash}`,
    "",
    "SECOND_WAVE_DONE_WHEN: re-verified prior findings with dispositions.",
    "",
    "- CORE-1 → STILL_REPRODUCIBLE: re-filed below as W2-1.",
    "",
    "### W2-1 Race on shutdown",
    "- EVIDENCE: calc.js:2 double writer observed live.",
    "- DEFECT: two writers race on shutdown.",
    "- REPAIR: serialize the writer.",
    "- VERIFY: run the suite twice.",
    "",
    "STATUS: SECOND_WAVE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(refiling, {
    ...base,
    waveId: "second",
    predecessorSha256: hash,
  });
  assert.equal(verdict.valid, true, verdict.detail);
  assert.deepEqual(verdict.tickets, ["W2-1 Race on shutdown"], "the re-filed finding counts exactly once");
  assert.equal(verdict.parsedFindings?.length, 1);
  assert.equal(verdict.parsedFindings?.[0]?.ticketKey, "W2-1");
});

test("a disposition bullet cannot smuggle a finding past the gate by hiding its fields", () => {
  // Without the no-findings marker, a report whose only "ticket" is a
  // disposition bullet must be rejected for having no ticket at all --
  // the disposition names a prior finding, not a verified new one.
  const hash = "e".repeat(64);
  const onlyDisposition = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: inspected the shipped sources and verified no core defect with evidence.",
    "",
    "- CORE-1 → SUPERSEDED-BY-VERIFICATION subject to the limitation.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(onlyDisposition, base);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "no-findings-marker-and-no-tickets");
});

test("prose verdict mentions are annotations, never incomplete findings (live-wave incident 2)", () => {
  // Run-5 live incident: the core wave opened its report with
  // `**CORE-1 is CONFIRMED_FIXED by inspection**, and each ticket must carry
  // the four fields in order` -- parsed as a CORE ticket with no fields, the
  // gate rejected the whole wave and the iteration failed.
  const prose = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: re-verified prior findings with dispositions.",
    "",
    "**CORE-1 is CONFIRMED_FIXED by inspection**, and each ticket must carry the four fields in order.",
    "",
    "NO VERIFIED CORE DEFECTS.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(prose, base);
  assert.equal(verdict.valid, true, verdict.detail);
  assert.deepEqual(verdict.tickets, [], "the prose verdict is not a finding");
});

test("an annotation line beside a real re-filed entry keeps the finding counted exactly once", () => {
  // Run-5 live incident, second wave: a REAL W2-1 entry with all four fields,
  // followed by an annotation `W2-1 ("..."): NO_REMAINING_OBJECTIVE_DEFECT ...
  // (Full four-field entry above.)` -- the annotation parsed as a second,
  // fieldless W2-1 and the wave was rejected for the missing fields.
  const hash = "f".repeat(64);
  const annotated = [
    `# ${PROJECT} -- second audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    `Predecessor artifact sha256: ${hash}`,
    "",
    "SECOND_WAVE_DONE_WHEN: checked lifecycle, cancellation and retry paths.",
    "",
    "### W2-1 Non-numeric operand coercion",
    "- EVIDENCE: calc.js:2 passes any operands to /.",
    "- DEFECT: no typed-input guard.",
    "- REPAIR: coerce or reject non-numeric operands.",
    "- VERIFY: run the suite.",
    "",
    "W2-1 (\"[P2] non-numeric operand coercion\"): NO_REMAINING_OBJECTIVE_DEFECT for the stated goal. (Full four-field entry above.)",
    "",
    "STATUS: SECOND_WAVE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(annotated, {
    ...base,
    waveId: "second",
    predecessorSha256: hash,
  });
  assert.equal(verdict.valid, true, verdict.detail);
  assert.deepEqual(verdict.tickets, ["W2-1 Non-numeric operand coercion"], "exactly the real entry counts");
  assert.equal(verdict.parsedFindings?.length, 1);
});

test("a fieldless entry without a verdict vocabulary still fails the gate honestly", () => {
  const incomplete = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: inspected the shipped sources and verified no core defect with evidence.",
    "",
    "### CORE-1 Something is wrong",
    "- EVIDENCE: a file and a line.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(incomplete, base);
  assert.equal(verdict.valid, false, "an incomplete finding must stay a rejection, not silently clean");
  assert.equal(verdict.reason, "ticket-missing-fields");
});

test("a clean marker wins over full-field disposition entries (live-wave incident 3)", () => {
  // Run-6 live incident: the wave said `NO VERIFIED CORE DEFECTS.` AND disposed
  // every prior finding as a complete four-field entry (`DEFECT: None
  // observed`, `REPAIR: No repair required`). Counting the disposition
  // entries' ticket ids turned the clean wave into a findings round and the
  // campaign never converged. The clean marker is the wave's own verdict:
  // `tickets` must agree with `parsedFindings`.
  const cleanWithFullEntries = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: prior findings dispositioned with live verification.",
    "",
    "### CORE-1",
    "EVIDENCE: `calc.js:1` adds; test run reported `add sums` green.",
    "DEFECT: None observed.",
    "REPAIR: No repair required.",
    "VERIFY: `node --test calc.test.mjs` → pass 2 / fail 0.",
    "",
    "### CORE-2",
    "EVIDENCE: `calc.js:2` guards zero; test run reported `divide guards zero` green.",
    "DEFECT: None observed for the supplied contract.",
    "REPAIR: No repair required.",
    "VERIFY: `node --test calc.test.mjs` → pass 2 / fail 0.",
    "",
    "NO VERIFIED CORE DEFECTS.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(cleanWithFullEntries, base);
  assert.equal(verdict.valid, true, verdict.detail);
  assert.deepEqual(verdict.tickets, [], "the wave's clean marker empties the ticket list");
  assert.deepEqual(verdict.parsedFindings, []);
});

test("a clean report cannot hide incomplete findings, unknown dispositions or a fenced verdict", () => {
  const report = (...body: string[]) => [
    `Project: ${PROJECT}`, `Run id: ${RUN_ID}`, "CORE_DONE_WHEN: verified the current tree.",
    ...body, "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const marker = "NO VERIFIED CORE DEFECTS.";
  for (const body of [
    ["### CORE-1: Missing name guard", "EVIDENCE: failing name regression", marker],
    ["### CORE-1: Missing name guard", marker],
    ["- CORE-1 → UNKNOWN: no verification was run", marker],
    ["```markdown", marker, "```"],
    ["### CORE-1", "EVIDENCE: regression demonstrates the defect.",
      "DEFECT: None observed initially, but the second case still fails.",
      "REPAIR: No repair required.", "VERIFY: regression failed.", marker],
  ]) {
    assert.equal(validateZaicodeAuditArtifact(report(...body), base).valid, false, body.join("\n"));
  }
  assert.equal(validateZaicodeAuditArtifact(report("- CORE-1 → CONFIRMED_FIXED: named regression passed", marker), base).valid, true);
});

test("without the clean marker the same full-field entries count as findings", () => {
  const withFindings = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: verified defects are filed with evidence.",
    "",
    "### CORE-1",
    "EVIDENCE: `calc.js:1` subtracts instead of adding.",
    "DEFECT: add returns a - b.",
    "REPAIR: return a + b.",
    "VERIFY: `node --test calc.test.mjs`.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(withFindings, base);
  assert.equal(verdict.valid, true, verdict.detail);
  assert.deepEqual(verdict.tickets, ["CORE-1"], "a real finding still counts");
  assert.equal(verdict.parsedFindings?.length, 1);
});

test("SAIHANDOFF §8: a clean marker cannot certify a filed defect", () => {
  const contradictory = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: verified defects are filed with evidence.",
    "",
    "### CORE-1",
    "EVIDENCE: `calc.js:1` subtracts instead of adding; the test fails live.",
    "DEFECT: add returns a - b so calc.test.mjs fails.",
    "REPAIR: return a + b.",
    "VERIFY: `node --test calc.test.mjs`.",
    "",
    "NO VERIFIED CORE DEFECTS.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(contradictory, base);
  assert.equal(verdict.valid, false, "the marker must not override a filed defect");
  assert.equal(verdict.reason, "contradictory-clean-marker");
});

test("SAIHANDOFF §8: a clean marker plus a STILL_REPRODUCIBLE prior verdict is contradictory", () => {
  const hash = "a".repeat(64);
  const contradictory = [
    `# ${PROJECT} -- second audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    `Predecessor artifact sha256: ${hash}`,
    "",
    "SECOND_WAVE_DONE_WHEN: prior findings dispositioned.",
    "",
    "- CORE-1 → STILL_REPRODUCIBLE: the subtraction defect remains live.",
    "",
    "NO NEW VERIFIED SECOND-WAVE DEFECTS.",
    "",
    "STATUS: SECOND_WAVE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(contradictory, {
    ...base,
    waveId: "second",
    predecessorSha256: hash,
  });
  assert.equal(verdict.valid, false, "a still-reproducible defect is never clean");
  assert.equal(verdict.reason, "contradictory-clean-marker");
});

test("SAIHANDOFF §8: the marker quoted inside an instruction is not the wave's verdict", () => {
  const quoted = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: verified defects are filed with evidence.",
    "",
    "> The prompt says: end with exactly `NO VERIFIED CORE DEFECTS.` when clean.",
    "",
    "### CORE-1",
    "EVIDENCE: `calc.js:1` subtracts instead of adding.",
    "DEFECT: add returns a - b.",
    "REPAIR: return a + b.",
    "VERIFY: `node --test calc.test.mjs`.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(quoted, base);
  assert.equal(verdict.valid, true, "the real finding is what counts");
  assert.deepEqual(verdict.tickets, ["CORE-1"], "a quoted marker does not make the wave clean");
  assert.equal(verdict.parsedFindings?.length, 1);
});

test("SAIHANDOFF §8: prose mentioning STILL_REPRODUCIBLE negated stays a valid clean report", () => {
  const negated = [
    `# ${PROJECT} -- core audit`,
    `Project: ${PROJECT}`,
    `Run id: ${RUN_ID}`,
    "",
    "CORE_DONE_WHEN: prior findings dispositioned with live verification.",
    "",
    "Prior CORE-1 is no longer STILL_REPRODUCIBLE; the source now adds and the suite is green twice.",
    "",
    "NO VERIFIED CORE DEFECTS.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(negated, base);
  assert.equal(verdict.valid, true, verdict.detail);
  assert.deepEqual(verdict.tickets, []);
});
