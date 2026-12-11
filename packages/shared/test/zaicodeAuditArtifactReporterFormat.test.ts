import assert from "node:assert/strict";
import test from "node:test";
import { validateZaicodeAuditArtifact } from "../src/zaicode-audit-validate.js";

const base = {
  projectName: "__SAITULS",
  runId: "10bbc232-c001-4261-a76f-0de7f4ce4412",
  waveId: "core",
  artifactExists: true,
};

function report(fields: string[]): string {
  return [
    "# AUDIT CORE — __SAITULS",
    `Run id: ${base.runId}`,
    "CORE_DONE_WHEN: every finding names file:line and RED/GREEN verification.",
    "",
    "## CORE-1 — cmd_start always fails",
    "Severity: CRITICAL",
    ...fields,
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
}

test("bold-only field headings are valid audit artifact fields", () => {
  const text = report(["**EVIDENCE**", "- line citation", "**DEFECT**", "- what breaks", "**REPAIR**", "- one-line fix", "**VERIFY**", "- RED then GREEN"]);
  const verdict = validateZaicodeAuditArtifact(text, base);
  assert.equal(verdict.valid, true, verdict.detail);
});

test("bold field headings with colons are also valid", () => {
  const text = report(["**EVIDENCE:**", "- line citation", "**DEFECT:**", "- what breaks", "**REPAIR:**", "- one-line fix", "**VERIFY:**", "- RED then GREEN"]);
  const verdict = validateZaicodeAuditArtifact(text, base);
  assert.equal(verdict.valid, true, verdict.detail);
});

const findings = ["EVIDENCE: app/core/map_document.gd:283-348", "- verified", "DEFECT: open() never resets edits", "- stale state", "REPAIR: reset at open()", "- one line", "VERIFY: RED then GREEN", "- test"];

test("T-629: a done marker written as a markdown heading is the same contract line", () => {
  const text = [
    "# AUDIT CORE — __SAITULS",
    `Run id: ${base.runId}`,
    "",
    "## CORE-1 — open() leaks state",
    "Severity: HIGH",
    ...findings,
    "",
    "## CORE_DONE_WHEN",
    "",
    "Every repair is applied and the suite is green.",
    "",
    "STATUS: AUDIT_CORE: COMPLETE",
  ].join("\n");
  const verdict = validateZaicodeAuditArtifact(text, base);
  assert.equal(verdict.valid, true, verdict.detail);
  assert.equal(verdict.tickets.length, 1);
});

test("T-629: a bold done marker is accepted and a missing marker is still refused", () => {
  const bold = report(findings).replace("CORE_DONE_WHEN:", "**CORE_DONE_WHEN:**");
  assert.equal(validateZaicodeAuditArtifact(bold, base).valid, true);
  const missing = report(findings).replace(/CORE_DONE_WHEN:.*/m, "Nothing to declare.");
  const verdict = validateZaicodeAuditArtifact(missing, base);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, "missing-done-marker");
});
