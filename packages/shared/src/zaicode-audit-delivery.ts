import { ZAICODE_AUDIT_QUICK3_PROFILE, zaicodeAuditQuick3Wave } from "./zaicode-audit-quick3.js";
import type { ZaicodeAuditPostAuditPolicy } from "./zaicode-audits.js";

/**
 * Publishing a finished A3 audit into the project's canonical SAIPEN inbox.
 *
 * The audit exists to be consumed by whoever runs the project next, and that is
 * not always this application: the operator may close ZAICODE, open the same
 * project in another harness and continue SAIPEN from the project's own state.
 * So the deliverable is not a row in a ZAICODE database or a path into its
 * profile directory -- it is one complete Markdown file in `<project>/audit/`,
 * allocated by SAIPEN and understandable without this application.
 *
 * Everything here is pure: the envelope, the operation identity, the owner
 * policy decision and the failure classification. The service performs the
 * launcher call and the durable writes; nothing in this file touches disk.
 */

/** The producer name SAIPEN records for this application. */
export const ZAICODE_AUDIT_DELIVERY_PRODUCER = "zaicode_a3";

/**
 * The version of this producer implementation, recorded in the envelope.
 *
 * Deliberately not the application version: that number moves with unrelated
 * UI work, while this is the delivery contract a consumer is reading. Bump it
 * only when the body layout or the envelope semantics change.
 */
export const ZAICODE_AUDIT_DELIVERY_VERSION = "1";

/** SAIPEN's own envelope schema version (`audit_envelope.FIELDS`). */
export const ZAICODE_AUDIT_DELIVERY_ENVELOPE_SCHEMA = 1;

/**
 * Where a completed audit stands with respect to the canonical inbox.
 *
 * `pending` is written BEFORE the launcher is called, so a crash between the
 * intent and the delivery leaves a record that says exactly what was attempted
 * and under which operation id -- which is what makes a retry idempotent instead
 * of a second audit. `delivered` is never set optimistically: it requires
 * SAIPEN's own committed layer and a digest match.
 */
export type ZaicodeAuditDeliveryState = "pending" | "delivered" | "failed";

export interface ZaicodeAuditDeliveryReceipt {
  state: ZaicodeAuditDeliveryState;
  /** The deterministic identity of this publication; retries reuse it verbatim. */
  producerOperationId: string;
  producerItemId: string;
  producer: string;
  /** sha256 of the exact bytes handed to SAIPEN. */
  bodySha256: string;
  /** SAIPEN's committed layer number, once it answered. */
  layer: number | null;
  /** SAIPEN's own digest for that layer; must equal bodySha256. */
  layerSha256: string | null;
  rel: string | null;
  /** True when SAIPEN reported that this operation already owned that layer. */
  idempotent: boolean;
  attemptedAt: string;
  deliveredAt: string | null;
  /** The last failure, in SAIPEN's own words or ours, when state is `failed`. */
  failure: string | null;
  /**
   * The failure class, stored rather than re-derived on the next pass: whether
   * a failure may be retried has to survive a restart, and re-parsing our own
   * prose to recover it is exactly the ambiguity this field removes.
   */
  failureClass: ZaicodeAuditDeliveryFailureClass | null;
  /** How many times this exact operation was attempted. */
  attempts: number;
  /**
   * Earliest time a recoverable failure may be retried.
   *
   * The controller polls, so "retry on the next pass" would spawn a launcher
   * every minute forever for the same unreachable installation. The backoff is
   * derived from the attempt count and stored, so a restart resumes the same
   * wait instead of resetting it.
   */
  nextAttemptAt: string | null;
  /**
   * The Quick3 wave digests and their predecessor chaining, recorded in the
   * receipt as well as the body so a later reader can prove which artifacts
   * this delivery described without re-deriving them from the campaign.
   */
  waveSha256: Record<string, string>;
  combinedSha256: string;
  sourceIdentity: string;
}

/**
 * How the campaign is allowed to treat the audit after publication.
 *
 * The distinction that matters is not "does ZAICODE repair" but "who owns the
 * findings". Once a complete audit is in SAIPEN's inbox, SAIPEN is the intake,
 * Work and remediation authority, and a second uncoordinated implementer --
 * ZAICODE's own queue or another harness -- would edit the same tree against
 * the same findings. `SAIPEN_OWNED` therefore publishes and then lets SAIPEN
 * admit the Work; whoever is admitted as its executor (this application or
 * another harness) runs it. `REPORTS_ONLY` publishes and stops.
 */
export type ZaicodeAuditRemediationOwner = "SAIPEN_OWNED" | "REPORTS_ONLY";

/**
 * The owner policy in force for a completed campaign.
 *
 * `REPORTS_ONLY` maps to itself. `FIX_WITH_SAIPEN` maps to `SAIPEN_OWNED`
 * rather than to a ZAICODE-local fix: the policy has always meant "SAIPEN does
 * the repair", and until this mapping existed the implementation was a ZAICODE
 * queue job that never told SAIPEN the audit existed. An absent policy is
 * `REPORTS_ONLY`, matching smart mode's own default and refusing to inherit a
 * repair mode the operator never chose.
 */
export function zaicodeAuditRemediationOwner(
  policy: ZaicodeAuditPostAuditPolicy | null | undefined,
): ZaicodeAuditRemediationOwner {
  return policy === "FIX_WITH_SAIPEN" ? "SAIPEN_OWNED" : "REPORTS_ONLY";
}

/**
 * The deterministic producer operation id for one campaign iteration.
 *
 * Derived from identities that cannot change while the same audit is being
 * published: the campaign id and the run id. A restart, a retried launcher call
 * or a re-entered completion boundary therefore asks for the same operation and
 * SAIPEN returns the layer it already committed. A NEW audit is a new campaign
 * with a new run id, so it is a new generation -- which is exactly the "changed
 * source or changed audited content needs a new operation identity" rule.
 *
 * SAIPEN accepts `[A-Za-z0-9][A-Za-z0-9_.-]*` up to 128 bytes, so the colons
 * that read well in ZAICODE's own keys are replaced with `-`.
 */
export function zaicodeAuditDeliveryOperationId(campaignId: string, runId: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/-+/g, "-");
  return `a3-${clean(campaignId)}-${clean(runId)}`;
}

/**
 * The item id SAIPEN records alongside the operation.
 *
 * Stable per audited generation rather than per retry: it names the thing that
 * was audited (campaign plus source identity), so two attempts at the same
 * publication carry the same item while a re-audit of changed sources does not.
 */
export function zaicodeAuditDeliveryItemId(campaignId: string, sourceIdentity: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/-+/g, "-");
  return `a3-${clean(campaignId)}-${clean(sourceIdentity).slice(0, 48)}`;
}

export interface ZaicodeAuditEnvelopeInput {
  producerVersion: string;
  producerItemId: string;
  createdAt: string;
  observedProject: string;
  /** Verified findings across the campaign, so a reader can size the work. */
  findings: number;
  /** Optional linkage: the layer this audit amends, if the caller knows it. */
  relatedAudit?: number | null;
}

/**
 * The optional leading envelope block.
 *
 * It is metadata and nothing else: SAIPEN parses it without rewriting a byte
 * (so the digest a producer computed is the digest the consumer sees) and
 * discards any verdict a producer asserts, forcing `PENDING`. Nothing here
 * claims authority, carries a credential, or says a human approved anything --
 * an audit body is a claim about code, never permission to change it.
 *
 * Hand-built rather than imported from SAIPEN's Python: this application must
 * produce the block without a Python runtime. The field set is SAIPEN's closed
 * list, and a field this build does not set is simply omitted.
 */
export function renderZaicodeAuditEnvelope(input: ZaicodeAuditEnvelopeInput): string {
  const lines = [
    "<!-- saipen-audit-envelope",
    `audit_schema: ${ZAICODE_AUDIT_DELIVERY_ENVELOPE_SCHEMA}`,
    `producer: ${ZAICODE_AUDIT_DELIVERY_PRODUCER}`,
    `producer_version: ${sanitizeEnvelopeValue(input.producerVersion)}`,
    `producer_item_id: ${sanitizeEnvelopeValue(input.producerItemId)}`,
    `created_at: ${sanitizeEnvelopeValue(input.createdAt)}`,
    `observed_project: ${sanitizeEnvelopeValue(input.observedProject)}`,
  ];
  if (input.relatedAudit !== null && input.relatedAudit !== undefined && input.relatedAudit > 0) {
    lines.push(`related_audit: ${input.relatedAudit}`);
  }
  lines.push("-->");
  return `${lines.join("\n")}\n`;
}

/**
 * SAIPEN's envelope grammar is `key: value` on one line with a 200-byte value
 * bound; a value that violates it makes the whole block unusable (which SAIPEN
 * degrades safely, but then the metadata is simply lost). Clamping here keeps
 * a long project name from costing the reader the producer identity.
 */
function sanitizeEnvelopeValue(value: string): string {
  const flat = value.replace(/[\r\n]+/g, " ").trim();
  return flat.length <= 200 ? flat : `${flat.slice(0, 197)}...`;
}

export interface ZaicodeAuditDeliveryBodyInput {
  envelope: string;
  /** The already-synthesized combined handoff, carried byte for byte. */
  combinedMarkdown: string;
  projectName: string;
  projectPath: string;
  sourceIdentity: string;
  campaignId: string;
  runId: string;
  /**
   * One identity a receiving agent can quote for "which audit iteration is
   * this". A Quick3 campaign IS one iteration (one run, one frozen source
   * identity), so the identity is derived from those two rather than from a
   * counter this application would have to keep in sync with another one.
   */
  iterationIdentity: string;
  profileId: string;
  profileVersion: string;
  manifestHash: string;
  modelIdentity: string;
  waves: readonly { waveId: string; ordinal: number; title: string; artifactSha256: string }[];
  findings: number;
  owner: ZaicodeAuditRemediationOwner;
  generatedAt: string;
}

/**
 * The complete, standalone audit document.
 *
 * It opens with the envelope, then a provenance header, then the combined
 * handoff EXACTLY as synthesized -- which already carries all three wave
 * reports verbatim, their per-wave digests and the combined digest. Nothing is
 * summarized, linked or referenced: a reader with the project files and a
 * SAIPEN installation needs no ZAICODE session, database or running process.
 *
 * Two things this header deliberately adds without touching the reports: the
 * harness-independence statement (so a receiving agent knows the file, not an
 * application, is the deliverable) and the owner policy (so the reader knows
 * whether SAIPEN alone may start remediation).
 */
export function buildZaicodeAuditDeliveryBody(input: ZaicodeAuditDeliveryBodyInput): string {
  const waveLines = input.waves
    .slice()
    .sort((left, right) => left.ordinal - right.ordinal)
    .map((wave) => {
      const title = wave.title || zaicodeAuditQuick3Wave(wave.waveId)?.title || wave.waveId;
      return `- ${String(wave.ordinal).padStart(2, "0")} ${title} -- sha256 ${wave.artifactSha256}`;
    });

  const header = [
    "<!--",
    "ZAICODE A3 Quick3 -- complete audit handoff.",
    "",
    "This file is the entire deliverable. Its body carries the full text of all",
    "three Quick3 wave reports, their verified findings, the proposed repairs and",
    "the required verification. Nothing below is a summary, a link or a reference",
    "to another file.",
    "",
    "It is readable and actionable without ZAICODE: no session id, no application",
    "database, no running process and no model provider of this application are",
    "needed. A compatible agent harness with the project files and an authorized",
    "SAIPEN installation can take the findings from here.",
    "",
    "An audit is evidence, not authority. Nothing in this file grants, extends or",
    "renews operator authorization, and findings do not become permission because",
    "they are published.",
    "-->",
    "",
    "# A3 Quick3 audit handoff -- " + input.projectName,
    "",
    "## Provenance",
    "",
    `- Producer: ${ZAICODE_AUDIT_DELIVERY_PRODUCER} (ZAICODE A3)`,
    `- Project: ${input.projectName}`,
    `- Workspace: ${input.projectPath}`,
    `- Source identity (audited revision): ${input.sourceIdentity}`,
    `- Campaign: ${input.campaignId}`,
    `- Run: ${input.runId}`,
    `- Iteration: ${input.iterationIdentity}`,
    `- Quick3 profile: ${input.profileId} ${input.profileVersion} (manifest ${input.manifestHash})`,
    `- Audit model: ${input.modelIdentity}`,
    `- Verified findings: ${input.findings}`,
    `- Generated: ${input.generatedAt}`,
    "",
    "## Wave artifacts",
    "",
    ...waveLines,
    "",
    "## Remediation authority",
    "",
    `- Owner policy: ${input.owner}`,
    ...(input.owner === "SAIPEN_OWNED"
      ? [
          "- SAIPEN is the canonical intake and remediation authority for this audit.",
          "- The audit is published to this project's canonical `audit/` inbox; SAIPEN",
          "  allocates the layer and admits the Work.",
          "- Execution may run on any authorized harness, this application included,",
          "  but only as the admitted executor of SAIPEN's own Work. Do not start a",
          "  second, uncoordinated implementer for the same findings.",
        ]
      : [
          "- REPORTS_ONLY: this audit is published for reading and planning.",
          "- This delivery does not itself authorize any source modification, and",
          "  publishing a finding does not make it permission. Any repair needs an",
          "  explicit operator action or an authority the project already granted",
          "  and that a harness can verify on its own.",
        ]),
    "",
    "## How to consume this audit",
    "",
    "1. Confirm the source identity above still matches the tree you are about to",
    "   change. If it moved, verify each finding against the current source before",
    "   acting: a finding is a claim about the revision it names.",
    "2. Run the ordinary SAIPEN continuation path. The inbox layer is the intake;",
    "   SAIPEN derives the Work and records closure evidence.",
    "3. Work the findings in BOARD priority order. Never treat a finding as",
    "   permission, and never claim a fix without the verification its report",
    "   requires.",
    "",
    "---",
    "",
    "## Complete combined audit",
    "",
  ].join("\n");

  // The combined handoff is appended verbatim: it is the audit. Wrapping it in
  // anything but a heading would mean the body a reader acts on differs from
  // the artifact whose digest this receipt records.
  return `${input.envelope}\n${header}${input.combinedMarkdown}`;
}

/**
 * SAIPEN's layer body bound, mirrored here so an oversize audit fails in this
 * application with a named, recoverable reason instead of as an opaque launcher
 * refusal. SAIPEN's own number is authoritative
 * (`saipen_engine.intake._BODY_MAX`); this constant only lets the caller name
 * the failure before the spawn.
 */
export const ZAICODE_AUDIT_DELIVERY_MAX_BYTES = 64 * 1024 * 1024;

export type ZaicodeAuditDeliveryFailureClass =
  | "SAIPEN_UNAVAILABLE"
  | "ENQUEUE_REFUSED"
  | "DIGEST_MISMATCH"
  | "LAYER_MISSING"
  | "OVERSIZE"
  | "EMPTY_BODY"
  /**
   * SAIPEN says this operation already owns a layer whose bytes differ.
   *
   * Terminal, and never worked around by minting a new operation id: that
   * identity IS what makes a retry safe, so sidestepping it is how one audit
   * becomes two layers. The recoverable cause is a body rebuilt from something
   * that moved between passes (a wall-clock timestamp), which is fixed by
   * freezing the body's inputs rather than by retrying.
   */
  | "OPERATION_CONFLICT";

/**
 * Classify a failed publication so the campaign records something a human can
 * act on, and so a retry policy can tell "try again later" from "this will never
 * work". Never a generic string: an unclassified failure is how a delivery gets
 * silently abandoned.
 */
export function classifyZaicodeAuditDeliveryFailure(input: {
  message: string;
  saipenCode?: string | null;
}): ZaicodeAuditDeliveryFailureClass {
  const code = (input.saipenCode ?? "").toUpperCase();
  if (code === "CONFLICT") return "OPERATION_CONFLICT";
  if (code === "VALIDATION_FAILED" && /bound|too large|exceeds/i.test(input.message)) return "OVERSIZE";
  if (code === "VALIDATION_FAILED" && /empty/i.test(input.message)) return "EMPTY_BODY";
  if (code === "INVALID_ID" || (code === "VALIDATION_FAILED" && /producer/i.test(input.message))) {
    return "ENQUEUE_REFUSED";
  }
  if (code === "ALLOCATOR_CORRUPT" || code === "PATH_ESCAPE" || code === "WRITER_BUSY") {
    return "ENQUEUE_REFUSED";
  }
  if (/cannot change the audit body/i.test(input.message)) return "OPERATION_CONFLICT";
  if (/digest|sha256/i.test(input.message)) return "DIGEST_MISMATCH";
  if (/not on disk|missing|absent/i.test(input.message)) return "LAYER_MISSING";
  if (/launcher|could not be resolved|spawn|timed out|unavailable|status query/i.test(input.message)) {
    return "SAIPEN_UNAVAILABLE";
  }
  return "ENQUEUE_REFUSED";
}

/**
 * Which failures may be retried on a later pass.
 *
 * Deliberately conservative: an oversize body, an empty body and a conflicting
 * operation identity cannot be fixed by waiting, so retrying them would spin
 * forever and bury the real cause. Everything else -- an unreachable launcher, a
 * busy allocator, a transient layer check -- is worth one more attempt on the
 * next completion event or restart.
 */
export function zaicodeAuditDeliveryIsRetryable(classification: ZaicodeAuditDeliveryFailureClass): boolean {
  return (
    classification !== "OVERSIZE" &&
    classification !== "EMPTY_BODY" &&
    classification !== "OPERATION_CONFLICT"
  );
}

/**
 * Does SAIPEN's answer prove the delivery?
 *
 * The receipt is only `delivered` when the launcher said ok, named a layer,
 * reported the bytes present on disk, and its digest equals the digest of the
 * bytes we sent. Anything weaker is not proof: a matching layer number with a
 * different digest means someone else's audit is sitting there, and treating
 * that as success would record a handoff that never happened.
 */
export function zaicodeAuditDeliveryIsCommitted(input: {
  ok: boolean;
  layer: unknown;
  sha256: unknown;
  present: unknown;
  bodySha256: string;
}): boolean {
  return (
    input.ok === true &&
    typeof input.layer === "number" &&
    Number.isInteger(input.layer) &&
    input.layer > 0 &&
    input.present === true &&
    typeof input.sha256 === "string" &&
    input.sha256 === input.bodySha256
  );
}

/** The profile identity a delivery records, resolved once so two readers agree. */
export function zaicodeAuditDeliveryProfileIdentity(): {
  profileId: string;
  profileVersion: string;
} {
  return {
    profileId: ZAICODE_AUDIT_QUICK3_PROFILE.id,
    profileVersion: ZAICODE_AUDIT_QUICK3_PROFILE.version,
  };
}

/**
 * How long to wait before the next attempt, from the number already made.
 *
 * The controller polls every minute, so "retry next pass" would spawn a
 * launcher per minute against an installation that is simply absent. The curve
 * starts at half a minute and doubles to a ten-minute ceiling: a transient lock
 * or a slow disk is retried promptly, and a machine without SAIPEN is not
 * hammered for as long as the application stays open. Deterministic on purpose
 * -- a jittered value stored in a receipt could not be re-derived after a
 * restart, and this module's whole point is that a restart resumes the same
 * decision.
 */
export function zaicodeAuditDeliveryRetryDelayMs(attempts: number): number {
  const made = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 1;
  const CEILING_MS = 10 * 60_000;
  const BASE_MS = 30_000;
  return Math.min(CEILING_MS, BASE_MS * 2 ** Math.min(made - 1, 10));
}

/** The subset of SAIPEN's `audit enqueue` answer this producer reads. */
export interface ZaicodeAuditEnqueueAnswer {
  ok: boolean;
  code: string | null;
  detail: string | null;
  layer: number | null;
  rel: string | null;
  sha256: string | null;
  present: boolean | null;
  idempotent: boolean | null;
}

/**
 * Read SAIPEN's answer out of the launcher's stdout.
 *
 * The launcher may print warnings before the payload, and a nonzero exit can
 * still carry a structured refusal -- which is the interesting case, because
 * its `code` and `detail` are what the operator needs. So this finds the JSON
 * object instead of assuming the whole stream is one, and reports a parse
 * failure as `ok: false` with no code rather than throwing: a delivery that
 * cannot be read is a failed delivery, not a crashed controller.
 */
export function parseZaicodeAuditEnqueueAnswer(output: string): ZaicodeAuditEnqueueAnswer {
  const empty = zaicodeAuditEnqueueFailure(null, "the SAIPEN launcher printed no JSON answer");
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return empty;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return { ...empty, detail: "the SAIPEN launcher answer is not parsable JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...empty, detail: "the SAIPEN launcher answer is not a JSON object" };
  }
  const layer = raw.layer;
  return {
    ok: raw.ok === true,
    code: typeof raw.code === "string" ? raw.code : null,
    detail:
      typeof raw.detail === "string"
        ? raw.detail
        : typeof raw.message === "string"
          ? raw.message
          : null,
    layer: typeof layer === "number" && Number.isInteger(layer) && layer > 0 ? layer : null,
    rel: typeof raw.rel === "string" ? raw.rel : null,
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : null,
    present: typeof raw.present === "boolean" ? raw.present : null,
    idempotent: typeof raw.idempotent === "boolean" ? raw.idempotent : null,
  };
}

/** A failure answer in SAIPEN's own shape, for a call that never reached it. */
export function zaicodeAuditEnqueueFailure(code: string | null, detail: string): ZaicodeAuditEnqueueAnswer {
  return {
    ok: false,
    code,
    detail,
    layer: null,
    rel: null,
    sha256: null,
    present: null,
    idempotent: null,
  };
}
