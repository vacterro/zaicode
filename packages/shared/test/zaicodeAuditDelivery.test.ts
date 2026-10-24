import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_AUDIT_DELIVERY_ENVELOPE_SCHEMA,
  ZAICODE_AUDIT_DELIVERY_MAX_BYTES,
  ZAICODE_AUDIT_DELIVERY_PRODUCER,
  ZAICODE_AUDIT_DELIVERY_VERSION,
  buildZaicodeAuditDeliveryBody,
  classifyZaicodeAuditDeliveryFailure,
  parseZaicodeAuditEnqueueAnswer,
  renderZaicodeAuditEnvelope,
  zaicodeAuditDeliveryIsCommitted,
  zaicodeAuditDeliveryIsRetryable,
  zaicodeAuditDeliveryItemId,
  zaicodeAuditDeliveryOperationId,
  zaicodeAuditDeliveryProfileIdentity,
  zaicodeAuditDeliveryRetryDelayMs,
  zaicodeAuditEnqueueFailure,
  zaicodeAuditRemediationOwner,
  type ZaicodeAuditDeliveryBodyInput,
} from "../src/zaicode-audit-delivery.js";
import { ZAICODE_AUDIT_QUICK3_PROFILE } from "../src/zaicode-audit-quick3.js";

/**
 * T-430 / WAVE 3. The delivery module is the part of publication that decides
 * identity, metadata and what counts as proof. It is pure on purpose, so every
 * rule here can be pinned without a launcher, a clock or a filesystem -- and so
 * a receiving reader can check the body this producer builds.
 *
 * The theme running through the file: a handoff is only delivered when SAIPEN
 * itself says the bytes are on disk under the digest we sent. Anything weaker
 * is a failure whose class decides whether waiting can help.
 */

const CAMPAIGN = "f0a1b2c3-d4e5-4f60-7182-93a4b5c6d7e8";
const RUN = "9f8e7d6c-5b4a-4938-2716-05f4e3d2c1b0";
const SOURCE = "git:ab12cd34 (dirty 3)";

const BODY_INPUT: ZaicodeAuditDeliveryBodyInput = {
  envelope: renderZaicodeAuditEnvelope({
    producerVersion: ZAICODE_AUDIT_DELIVERY_VERSION,
    producerItemId: "a3-item-1",
    createdAt: "2026-10-24T12:00:00.000Z",
    observedProject: "Fixture",
    findings: 3,
  }),
  combinedMarkdown: "# AUDIT ALL 3 -- Fixture\n\n## AUDIT CORE\n\nverified core text\n",
  projectName: "Fixture",
  projectPath: "V:\\fixtures\\Fixture",
  sourceIdentity: SOURCE,
  campaignId: CAMPAIGN,
  runId: RUN,
  iterationIdentity: `${RUN} @ ${SOURCE}`,
  profileId: ZAICODE_AUDIT_QUICK3_PROFILE.id,
  profileVersion: ZAICODE_AUDIT_QUICK3_PROFILE.version,
  manifestHash: "manifest-sha",
  modelIdentity: "local/test-model",
  waves: [
    { waveId: "performance", ordinal: 3, title: "AUDIT PERFORMANCE", artifactSha256: "c".repeat(64) },
    { waveId: "core", ordinal: 1, title: "AUDIT CORE", artifactSha256: "a".repeat(64) },
    { waveId: "second", ordinal: 2, title: "AUDIT SECOND WAVE", artifactSha256: "b".repeat(64) },
  ],
  findings: 3,
  owner: "SAIPEN_OWNED",
  generatedAt: "2026-10-24T12:00:00.000Z",
};

// ---- envelope ---------------------------------------------------------------

test("the envelope is a closed SAIPEN block that states producer identity and nothing else", () => {
  const envelope = renderZaicodeAuditEnvelope({
    producerVersion: "1",
    producerItemId: "a3-item-1",
    createdAt: "2026-10-24T12:00:00.000Z",
    observedProject: "Fixture",
    findings: 3,
  });
  const lines = envelope.split("\n");
  assert.equal(lines[0], "<!-- saipen-audit-envelope");
  assert.ok(lines.includes("-->"));
  assert.equal(lines.filter((line) => line === "-->").length, 1);
  const keys = lines
    .slice(1, -2)
    .filter(Boolean)
    .map((line) => line.slice(0, line.indexOf(":")));
  // `findings` is not a SAIPEN envelope field: the count belongs in the body
  // where a reader can see it, not in a metadata block SAIPEN would discard.
  assert.deepEqual(keys, [
    "audit_schema",
    "producer",
    "producer_version",
    "producer_item_id",
    "created_at",
    "observed_project",
  ]);
  assert.equal(
    lines[1],
    `audit_schema: ${ZAICODE_AUDIT_DELIVERY_ENVELOPE_SCHEMA}`,
  );
  assert.equal(lines[2], `producer: ${ZAICODE_AUDIT_DELIVERY_PRODUCER}`);
  assert.equal(lines[3], "producer_version: 1");
});

test("an unset related audit is omitted rather than written empty", () => {
  const envelope = renderZaicodeAuditEnvelope({
    producerVersion: "1",
    producerItemId: "a3-item-1",
    createdAt: "2026-10-24T12:00:00.000Z",
    observedProject: "Fixture",
    findings: 0,
    relatedAudit: null,
  });
  assert.ok(!envelope.includes("related_audit"));
});

test("a set related audit is recorded as a positive layer number", () => {
  const envelope = renderZaicodeAuditEnvelope({
    producerVersion: "1",
    producerItemId: "a3-item-1",
    createdAt: "2026-10-24T12:00:00.000Z",
    observedProject: "Fixture",
    findings: 0,
    relatedAudit: 7,
  });
  assert.ok(envelope.includes("\nrelated_audit: 7\n"));
});

test("the envelope carries no credential, verdict or authorization claim", () => {
  const envelope = renderZaicodeAuditEnvelope({
    producerVersion: "1",
    producerItemId: "a3-item-1",
    createdAt: "2026-10-24T12:00:00.000Z",
    observedProject: "Fixture",
    findings: 1,
  });
  for (const forbidden of [
    "token",
    "authorization",
    "authorized",
    "approve",
    "verdict",
    "maintainer",
    "password",
    "secret",
  ]) {
    assert.ok(!envelope.toLowerCase().includes(forbidden), `envelope must not mention ${forbidden}`);
  }
});

test("a multi-line or over-long envelope value is flattened and clamped to SAIPEN's 200-byte bound", () => {
  const envelope = renderZaicodeAuditEnvelope({
    producerVersion: "1",
    producerItemId: "a3-item-1",
    createdAt: "2026-10-24T12:00:00.000Z",
    observedProject: `${"x".repeat(400)}\nsecond line: 1`,
    findings: 0,
  });
  const value = /^observed_project: (.*)$/m.exec(envelope)?.[1] ?? "";
  assert.ok(!value.includes("\n"));
  assert.ok(!envelope.includes("\nsecond line"), "a value must not smuggle a second field");
  assert.ok(value.length <= 200);
  assert.ok(value.endsWith("..."));
});

// ---- identity ---------------------------------------------------------------

test("the operation id is deterministic and survives a retry byte for byte", () => {
  const first = zaicodeAuditDeliveryOperationId(CAMPAIGN, RUN);
  const retried = zaicodeAuditDeliveryOperationId(CAMPAIGN, RUN);
  assert.equal(first, retried);
  assert.match(first, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
  assert.ok(Buffer.byteLength(first, "utf8") <= 128);
});

test("a different run is a different operation, so a re-audit is a new generation", () => {
  assert.notEqual(
    zaicodeAuditDeliveryOperationId(CAMPAIGN, RUN),
    zaicodeAuditDeliveryOperationId(CAMPAIGN, "another-run"),
  );
});

test("characters SAIPEN rejects are folded into the id instead of poisoning it", () => {
  const id = zaicodeAuditDeliveryOperationId("campaign:1/2", "run 3");
  assert.equal(id, "a3-campaign-1-2-run-3");
  assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
});

test("the item id names the audited generation, not the retry", () => {
  const first = zaicodeAuditDeliveryItemId(CAMPAIGN, SOURCE);
  assert.equal(first, zaicodeAuditDeliveryItemId(CAMPAIGN, SOURCE));
  assert.notEqual(first, zaicodeAuditDeliveryItemId(CAMPAIGN, "git:ffee0011 (clean)"));
  assert.match(first, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
  assert.ok(Buffer.byteLength(first, "utf8") <= 128);
});

// ---- body ------------------------------------------------------------------

test("the body ends with the combined artifact byte for byte", () => {
  const body = buildZaicodeAuditDeliveryBody(BODY_INPUT);
  assert.ok(body.endsWith(BODY_INPUT.combinedMarkdown));
  assert.ok(body.startsWith(BODY_INPUT.envelope));
});

test("the body carries the actual finding text, not a pointer to it", () => {
  const combined = [
    "# AUDIT ALL 3 -- Fixture",
    "",
    "## AUDIT CORE",
    "",
    "EVIDENCE: packages/shared/src/thing.ts:41 ignores the null case.",
    "DEFECT: the caller dereferences undefined.",
    "REPAIR: widen the guard.",
    "VERIFY: node --test test/thing.test.ts",
    "",
  ].join("\n");
  const body = buildZaicodeAuditDeliveryBody({ ...BODY_INPUT, combinedMarkdown: combined });
  for (const needle of [
    "packages/shared/src/thing.ts:41",
    "the caller dereferences undefined.",
    "widen the guard.",
    "node --test test/thing.test.ts",
  ]) {
    assert.ok(body.includes(needle), `body must carry ${JSON.stringify(needle)}`);
  }
});

test("the body proves harness independence in its own words", () => {
  const body = buildZaicodeAuditDeliveryBody(BODY_INPUT);
  assert.match(body, /no session id/i);
  assert.match(body, /no application\s+database/i);
  assert.match(body, /without ZAICODE/i);
  assert.match(body, /evidence, not authority/i);
});

test("the wave table is ordered by ordinal regardless of input order", () => {
  const body = buildZaicodeAuditDeliveryBody(BODY_INPUT);
  const core = body.indexOf("AUDIT CORE -- sha256 " + "a".repeat(64));
  const second = body.indexOf("AUDIT SECOND WAVE -- sha256 " + "b".repeat(64));
  const performance = body.indexOf("AUDIT PERFORMANCE -- sha256 " + "c".repeat(64));
  assert.ok(core > 0 && second > core && performance > second);
});

test("every wave digest in the body is the digest recorded for that wave", () => {
  const body = buildZaicodeAuditDeliveryBody(BODY_INPUT);
  for (const wave of BODY_INPUT.waves) {
    assert.ok(body.includes(`sha256 ${wave.artifactSha256}`), `${wave.waveId} digest missing`);
  }
});

test("SAIPEN_OWNED tells the reader not to start a second implementer", () => {
  const body = buildZaicodeAuditDeliveryBody({ ...BODY_INPUT, owner: "SAIPEN_OWNED" });
  assert.match(body, /not start a\s+second, uncoordinated implementer/i);
  assert.match(body, /canonical intake and remediation authority/i);
});

test("REPORTS_ONLY does not hand out permission the audit never had", () => {
  const body = buildZaicodeAuditDeliveryBody({ ...BODY_INPUT, owner: "REPORTS_ONLY" });
  assert.match(body, /does not itself authorize/i);
  assert.match(body, /publishing a finding does not make it permission/i);
  assert.ok(!/not start a\s+second, uncoordinated implementer/i.test(body));
});

test("the body never injects an application-specific tool call", () => {
  const body = buildZaicodeAuditDeliveryBody(BODY_INPUT);
  assert.ok(!/<read_file|<list_dir|node_repl|computer_use/i.test(body));
});

test("the body names the exact source identity a reader must re-check", () => {
  const body = buildZaicodeAuditDeliveryBody(BODY_INPUT);
  assert.ok(body.includes(SOURCE));
  assert.match(body, /still matches the tree/i);
});

test("the mirrored size bound stays at SAIPEN's own maximum", () => {
  assert.equal(ZAICODE_AUDIT_DELIVERY_MAX_BYTES, 64 * 1024 * 1024);
});

test("the recorded profile identity is the shipped Quick3 profile", () => {
  assert.deepEqual(zaicodeAuditDeliveryProfileIdentity(), {
    profileId: ZAICODE_AUDIT_QUICK3_PROFILE.id,
    profileVersion: ZAICODE_AUDIT_QUICK3_PROFILE.version,
  });
});

test("the body is a pure function of its inputs, so a retry produces identical bytes", () => {
  // SAIPEN refuses a retry whose bytes differ under the same operation id, so
  // every input here has to be frozen by the caller. This test is the contract:
  // same input, same digest, across time.
  const first = buildZaicodeAuditDeliveryBody(BODY_INPUT);
  const second = buildZaicodeAuditDeliveryBody({ ...BODY_INPUT });
  assert.equal(second, first);
  assert.equal(Buffer.from(second, "utf8").toString("utf8"), first);
});

// ---- owner policy ----------------------------------------------------------

test("FIX_WITH_SAIPEN becomes SAIPEN_OWNED, never a ZAICODE-local fix", () => {
  assert.equal(zaicodeAuditRemediationOwner("FIX_WITH_SAIPEN"), "SAIPEN_OWNED");
});

test("REPORTS_ONLY, absent and unknown policies all stay REPORTS_ONLY", () => {
  assert.equal(zaicodeAuditRemediationOwner("REPORTS_ONLY"), "REPORTS_ONLY");
  assert.equal(zaicodeAuditRemediationOwner(null), "REPORTS_ONLY");
  assert.equal(zaicodeAuditRemediationOwner(undefined), "REPORTS_ONLY");
});

// ---- failure classification ------------------------------------------------

test("an oversized body is a permanent, non-retryable failure", () => {
  const failure = classifyZaicodeAuditDeliveryFailure({
    message: "body exceeds the maximum layer size",
    saipenCode: "VALIDATION_FAILED",
  });
  assert.equal(failure, "OVERSIZE");
  assert.equal(zaicodeAuditDeliveryIsRetryable(failure), false);
});

test("an empty body is permanent", () => {
  const failure = classifyZaicodeAuditDeliveryFailure({
    message: "body is empty",
    saipenCode: "VALIDATION_FAILED",
  });
  assert.equal(failure, "EMPTY_BODY");
  assert.equal(zaicodeAuditDeliveryIsRetryable(failure), false);
});

test("a digest disagreement is recorded as such so it is not mistaken for success", () => {
  assert.equal(
    classifyZaicodeAuditDeliveryFailure({ message: "layer sha256 does not match the staged bytes" }),
    "DIGEST_MISMATCH",
  );
  assert.equal(zaicodeAuditDeliveryIsRetryable("DIGEST_MISMATCH"), true);
});

test("an absent launcher is retryable, because the installation may come back", () => {
  const failure = classifyZaicodeAuditDeliveryFailure({
    message: "SAIPEN launcher could not be resolved on this host",
  });
  assert.equal(failure, "SAIPEN_UNAVAILABLE");
  assert.equal(zaicodeAuditDeliveryIsRetryable(failure), true);
});

test("each named enqueue refusal is classified instead of collapsing into one string", () => {
  assert.equal(classifyZaicodeAuditDeliveryFailure({ message: "x", saipenCode: "INVALID_ID" }), "ENQUEUE_REFUSED");
  assert.equal(
    classifyZaicodeAuditDeliveryFailure({ message: "x", saipenCode: "ALLOCATOR_CORRUPT" }),
    "ENQUEUE_REFUSED",
  );
  assert.equal(classifyZaicodeAuditDeliveryFailure({ message: "x", saipenCode: "PATH_ESCAPE" }), "ENQUEUE_REFUSED");
  assert.equal(classifyZaicodeAuditDeliveryFailure({ message: "x", saipenCode: "WRITER_BUSY" }), "ENQUEUE_REFUSED");
  assert.equal(classifyZaicodeAuditDeliveryFailure({ message: "x" }), "ENQUEUE_REFUSED");
});

test("a layer reported absent after the write is a layer failure, not a refusal", () => {
  assert.equal(
    classifyZaicodeAuditDeliveryFailure({ message: "committed layer is not on disk" }),
    "LAYER_MISSING",
  );
});

test("an operation that already owns different bytes is terminal, never retried with a new id", () => {
  assert.equal(
    classifyZaicodeAuditDeliveryFailure({
      message: "producer_operation_id 'x' already enqueued abc; a retry cannot change the audit body",
      saipenCode: "CONFLICT",
    }),
    "OPERATION_CONFLICT",
  );
  assert.equal(zaicodeAuditDeliveryIsRetryable("OPERATION_CONFLICT"), false);
  // The prose alone is enough: a launcher that prints the detail without the code
  // must not degrade into a generic retryable refusal.
  assert.equal(
    classifyZaicodeAuditDeliveryFailure({ message: "a retry cannot change the audit body" }),
    "OPERATION_CONFLICT",
  );
});

// ---- proof of delivery -----------------------------------------------------

const DIGEST = "d".repeat(64);

test("only SAIPEN's own ok + layer + present + matching digest proves delivery", () => {
  assert.equal(
    zaicodeAuditDeliveryIsCommitted({ ok: true, layer: 3, sha256: DIGEST, present: true, bodySha256: DIGEST }),
    true,
  );
});

test("a matching layer number with a different digest is not a delivery", () => {
  assert.equal(
    zaicodeAuditDeliveryIsCommitted({
      ok: true,
      layer: 3,
      sha256: "e".repeat(64),
      present: true,
      bodySha256: DIGEST,
    }),
    false,
  );
});

test("bytes SAIPEN does not report present are not a delivery", () => {
  assert.equal(
    zaicodeAuditDeliveryIsCommitted({ ok: true, layer: 3, sha256: DIGEST, present: false, bodySha256: DIGEST }),
    false,
  );
  assert.equal(
    zaicodeAuditDeliveryIsCommitted({ ok: true, layer: 3, sha256: DIGEST, present: null, bodySha256: DIGEST }),
    false,
  );
});

test("a refusal, a missing layer or a fractional layer is not a delivery", () => {
  for (const layer of [null, undefined, 0, -1, 1.5, "3"]) {
    assert.equal(
      zaicodeAuditDeliveryIsCommitted({ ok: true, layer, sha256: DIGEST, present: true, bodySha256: DIGEST }),
      false,
      `layer ${String(layer)} must not prove delivery`,
    );
  }
  assert.equal(
    zaicodeAuditDeliveryIsCommitted({ ok: false, layer: 3, sha256: DIGEST, present: true, bodySha256: DIGEST }),
    false,
  );
});

// ---- answer parsing --------------------------------------------------------

test("a JSON payload printed after warnings is still read", () => {
  const answer = parseZaicodeAuditEnqueueAnswer(
    [
      "warning: SAIPEN_HOME not set, using the project STATE",
      '{"ok": true, "code": "AUDIT_ENQUEUED", "layer": 4, "rel": "audit/4.md",',
      ' "sha256": "' + DIGEST + '", "present": true, "idempotent": false}',
    ].join("\n"),
  );
  assert.equal(answer.ok, true);
  assert.equal(answer.code, "AUDIT_ENQUEUED");
  assert.equal(answer.layer, 4);
  assert.equal(answer.rel, "audit/4.md");
  assert.equal(answer.sha256, DIGEST);
  assert.equal(answer.present, true);
  assert.equal(answer.idempotent, false);
});

test("a structured refusal on a nonzero exit keeps its code and detail", () => {
  const answer = parseZaicodeAuditEnqueueAnswer(
    '{"ok": false, "code": "INVALID_ID", "detail": "producer_operation_id is not a safe id"}',
  );
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "INVALID_ID");
  assert.match(answer.detail ?? "", /safe id/);
  assert.equal(answer.layer, null);
});

test("a payload that only carries a message still yields that prose", () => {
  const answer = parseZaicodeAuditEnqueueAnswer('{"ok": false, "code": "NEEDS_REPAIR", "message": "allocator drift"}');
  assert.equal(answer.detail, "allocator drift");
});

test("unparsable output is a failure, never a thrown error", () => {
  for (const garbage of ["", "no json here", "{\"ok\": ", "[1,2,3]"]) {
    const answer = parseZaicodeAuditEnqueueAnswer(garbage);
    assert.equal(answer.ok, false);
    assert.equal(answer.layer, null);
    assert.ok(answer.detail);
  }
});

test("a non-positive or non-integer layer in the answer is discarded", () => {
  for (const layer of ['0', '-2', '1.5', '"3"', "null"]) {
    const answer = parseZaicodeAuditEnqueueAnswer(`{"ok": true, "layer": ${layer}}`);
    assert.equal(answer.layer, null, `layer ${layer} must not be accepted`);
  }
});

test("a never-attempted call has the same shape as a real refusal", () => {
  const answer = zaicodeAuditEnqueueFailure("SAIPEN_UNAVAILABLE", "no launcher");
  assert.deepEqual(Object.keys(answer).sort(), [
    "code",
    "detail",
    "idempotent",
    "layer",
    "ok",
    "present",
    "rel",
    "sha256",
  ]);
  assert.equal(answer.ok, false);
  assert.equal(answer.layer, null);
});

// ---- retry backoff ---------------------------------------------------------

test("the retry delay starts promptly, doubles and stops at ten minutes", () => {
  assert.equal(zaicodeAuditDeliveryRetryDelayMs(1), 30_000);
  assert.equal(zaicodeAuditDeliveryRetryDelayMs(2), 60_000);
  assert.equal(zaicodeAuditDeliveryRetryDelayMs(3), 120_000);
  assert.equal(zaicodeAuditDeliveryRetryDelayMs(5), 480_000);
  assert.equal(zaicodeAuditDeliveryRetryDelayMs(6), 600_000);
  assert.equal(zaicodeAuditDeliveryRetryDelayMs(500), 600_000);
});

test("a nonsensical attempt count falls back to the first step instead of stalling forever", () => {
  for (const attempts of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(zaicodeAuditDeliveryRetryDelayMs(attempts), 30_000);
  }
});

test("the backoff is deterministic, so a restart resumes the same wait", () => {
  assert.equal(zaicodeAuditDeliveryRetryDelayMs(4), zaicodeAuditDeliveryRetryDelayMs(4));
});
