import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type {
  ResolvedZaicodeQualityPolicy,
  ZaicodeQualityEvidenceReceipt,
  ZaicodeQualityObligation,
} from "@zcode/shared";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../deps.js";
import type { QualityEvidenceRejectionCode } from "./quality-evidence-validation.js";

/**
 * Artifact-backed quality evidence (T-659 / SAIHANDOFF MODE 2 §6, T-661 §5).
 *
 * The runtime owner may mint a normalized receipt for a model-PROPOSED design
 * artifact after verifying the actual file bytes itself. The model never
 * creates the trusted record; it only points at a file.
 *
 * MODE 2 §5 separates four states that byte length used to collapse into one:
 *
 *   ARTIFACT_EXISTS            the path resolves to a non-empty file
 *   ARTIFACT_INTEGRITY_VERIFIED a digest proves which bytes were observed
 *   ARTIFACT_RELEVANCE_ASSESSED the bytes actually address this obligation
 *   OBLIGATION_ACCEPTED         a reasoned assessment ties them to the objective
 *
 * A digest proves which bytes were observed. It does not prove that the bytes
 * satisfy an engineering obligation, so 200 repeated characters, an empty
 * heading with padding, an unrelated source file or an unrelated historical
 * document must never become a PASS.
 */

export const MIN_DESIGN_ARTIFACT_BYTES = 200;
/** Below this the "assessment" is a phrase, not reasoning about the work. */
const MIN_ASSESSMENT_CHARS = 80;
const MIN_DISTINCT_CHARS = 24;
const MAX_DOMINANT_CHAR_RATIO = 0.35;
const MIN_DISTINCT_WORDS = 40;
const MIN_BODY_LINES = 3;
const MIN_BODY_CHARS = 240;

const DESIGN_OBLIGATIONS: ReadonlySet<ZaicodeQualityObligation> = new Set([
  "root_cause_research",
  "alternative_evaluation",
  "refinement",
]);

/**
 * What each design obligation must actually discuss. Padding, headings and
 * unrelated documents carry none of these terms in combination.
 */
const OBLIGATION_TERMS: Record<
  "root_cause_research" | "alternative_evaluation" | "refinement",
  { required: number; terms: readonly string[] }
> = {
  root_cause_research: {
    required: 3,
    terms: [
      "root cause",
      "cause",
      "reproduc",
      "mechanism",
      "fault",
      "defect",
      "investigat",
      "diagnos",
      "regression",
      "failure",
      "why it",
    ],
  },
  alternative_evaluation: {
    required: 3,
    terms: [
      "alternative",
      "option",
      "trade-off",
      "tradeoff",
      "compared",
      "comparison",
      "rejected",
      "chosen",
      "versus",
      "instead of",
      "candidate",
    ],
  },
  refinement: {
    required: 2,
    terms: [
      "refine",
      "improve",
      "rework",
      "simplif",
      "strengthen",
      "tighten",
      "revised",
      "revis",
      "follow-up",
      "second pass",
    ],
  },
};

const STOPWORD_TOKENS: ReadonlySet<string> = new Set([
  "about",
  "after",
  "again",
  "against",
  "already",
  "because",
  "before",
  "being",
  "could",
  "current",
  "every",
  "implement",
  "improve",
  "please",
  "should",
  "there",
  "these",
  "thing",
  "through",
  "using",
  "verify",
  "which",
  "while",
  "would",
]);

export type DesignArtifactAssessmentCode =
  | "ARTIFACT_NOT_TEXT"
  | "ARTIFACT_PADDING"
  | "ARTIFACT_HEADING_ONLY"
  | "ARTIFACT_OBLIGATION_IRRELEVANT"
  | "ARTIFACT_OBJECTIVE_IRRELEVANT"
  | "ARTIFACT_ASSESSMENT_UNREASONED";

export type DesignArtifactAssessment =
  | { ok: true; detail: string }
  | { ok: false; code: DesignArtifactAssessmentCode; detail: string };

export type ResolvedArtifact =
  | { ok: true; fullPath: string; digest: string; size: number; mtimeMs: number }
  | { ok: false; code: QualityEvidenceRejectionCode; detail: string };

export function resolveArtifactOnDisk(
  artifactPath: string,
  workspaceRoot?: string,
): ResolvedArtifact {
  const trimmed = artifactPath.trim();
  const fullPath =
    isAbsolute(trimmed) || !workspaceRoot ? trimmed : resolve(workspaceRoot, trimmed);
  if (!existsSync(fullPath)) {
    return { ok: false, code: "ARTIFACT_NOT_FOUND", detail: `artifact does not exist: ${trimmed}` };
  }
  try {
    const info = statSync(fullPath);
    if (!info.isFile() || info.size === 0) {
      return {
        ok: false,
        code: "ARTIFACT_NOT_FOUND",
        detail: `artifact is empty or not a file: ${trimmed}`,
      };
    }
    const digest = createHash("sha256").update(readFileSync(fullPath)).digest("hex");
    return { ok: true, fullPath, digest, size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    return {
      ok: false,
      code: "ARTIFACT_NOT_FOUND",
      detail: `artifact unreadable (${trimmed}): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function distinctObjectiveTokens(objective: string): string[] {
  const tokens = objective
    .toLowerCase()
    .split(/[^a-z0-9\u0400-\u04ff]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 5 && !STOPWORD_TOKENS.has(token));
  return [...new Set(tokens)];
}

/**
 * Deterministic substance assessment of an artifact against one obligation.
 *
 * This is the Host's relevance gate, not the independent reviewer's verdict: it
 * can only refuse, never invent substance. Repeating one character, padding an
 * empty heading, or pointing at an unrelated file fails here regardless of how
 * exact the digest is.
 */
export function assessDesignArtifact(input: {
  artifactPath: string;
  obligationId: "root_cause_research" | "alternative_evaluation" | "refinement";
  objective?: string;
  assessmentText?: string;
}): DesignArtifactAssessment {
  const disk = resolveArtifactOnDisk(input.artifactPath);
  if (!disk.ok) return { ok: false, code: "ARTIFACT_NOT_TEXT", detail: disk.detail };

  let bytes: Buffer;
  try {
    bytes = readFileSync(disk.fullPath);
  } catch (error) {
    return {
      ok: false,
      code: "ARTIFACT_NOT_TEXT",
      detail: `artifact unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (bytes.includes(0)) {
    return { ok: false, code: "ARTIFACT_NOT_TEXT", detail: "artifact is binary, not a document" };
  }
  const text = bytes.toString("utf8");
  const printable = [...text].filter((character) => character >= " " || /\s/.test(character));
  if (printable.length / Math.max(1, text.length) < 0.9) {
    return { ok: false, code: "ARTIFACT_NOT_TEXT", detail: "artifact is mostly non-text bytes" };
  }

  // Padding: one character, or a handful of them, repeated to reach a size.
  const nonSpace = text.replace(/\s+/g, "");
  if (nonSpace.length < MIN_DESIGN_ARTIFACT_BYTES) {
    return {
      ok: false,
      code: "ARTIFACT_PADDING",
      detail: `artifact has ${nonSpace.length} non-whitespace characters`,
    };
  }
  const frequency = new Map<string, number>();
  for (const character of nonSpace) {
    frequency.set(character, (frequency.get(character) ?? 0) + 1);
  }
  if (frequency.size < MIN_DISTINCT_CHARS) {
    return {
      ok: false,
      code: "ARTIFACT_PADDING",
      detail: `artifact uses only ${frequency.size} distinct characters`,
    };
  }
  const dominant = Math.max(...frequency.values()) / nonSpace.length;
  if (dominant > MAX_DOMINANT_CHAR_RATIO) {
    return {
      ok: false,
      code: "ARTIFACT_PADDING",
      detail: `one character is ${Math.round(dominant * 100)}% of the artifact`,
    };
  }
  const words = new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u0400-\u04ff]+/)
      .filter((word) => word.length >= 3),
  );
  if (words.size < MIN_DISTINCT_WORDS) {
    return {
      ok: false,
      code: "ARTIFACT_PADDING",
      detail: `artifact repeats ${words.size} distinct words`,
    };
  }

  // Empty headings with padding underneath: headings carry no engineering content.
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const bodyLines = lines.filter(
    (line) => line.length > 0 && !/^#{1,6}\s/.test(line) && !/^[-=*_]{2,}$/.test(line),
  );
  const bodyChars = bodyLines.reduce((total, line) => total + line.length, 0);
  if (bodyLines.length < MIN_BODY_LINES || bodyChars < MIN_BODY_CHARS) {
    return {
      ok: false,
      code: "ARTIFACT_HEADING_ONLY",
      detail: `artifact carries ${bodyLines.length} content line(s), ${bodyChars} characters of body`,
    };
  }

  // Obligation relevance: the document has to discuss this obligation's subject.
  const lower = text.toLowerCase();
  const vocabulary = OBLIGATION_TERMS[input.obligationId];
  const hits = vocabulary.terms.filter((term) => lower.includes(term));
  if (hits.length < vocabulary.required) {
    return {
      ok: false,
      code: "ARTIFACT_OBLIGATION_IRRELEVANT",
      detail: `${input.obligationId} needs ${vocabulary.required} of its own terms, the artifact has ${hits.length}`,
    };
  }

  // Tie the artifact to the original requirement, not to an unrelated document.
  const objectiveTokens = distinctObjectiveTokens(input.objective ?? "");
  if (objectiveTokens.length > 0) {
    const bound = objectiveTokens.filter((token) => lower.includes(token));
    if (bound.length === 0) {
      return {
        ok: false,
        code: "ARTIFACT_OBJECTIVE_IRRELEVANT",
        detail: "the artifact never names the active objective's subject",
      };
    }
  }

  // A reasoned assessment: the claim must say what it judged, not just point.
  const assessment = (input.assessmentText ?? "").trim();
  if (assessment.length < MIN_ASSESSMENT_CHARS) {
    return {
      ok: false,
      code: "ARTIFACT_ASSESSMENT_UNREASONED",
      detail: `the assessment is ${assessment.length} characters, below ${MIN_ASSESSMENT_CHARS}`,
    };
  }
  const assessmentHits = vocabulary.terms.filter((term) =>
    assessment.toLowerCase().includes(term),
  );
  if (assessmentHits.length < 2) {
    return {
      ok: false,
      code: "ARTIFACT_ASSESSMENT_UNREASONED",
      detail: `the assessment does not reason about ${input.obligationId}`,
    };
  }

  return {
    ok: true,
    detail: `${input.obligationId} assessed over ${bodyChars} characters of body and ${hits.length} obligation terms`,
  };
}

/** The Host's own goal record is the authoritative original requirement source. */
export function goalRequirementReceipt(
  target: SessionGoal,
  policy: ResolvedZaicodeQualityPolicy,
): ZaicodeQualityEvidenceReceipt {
  const createdMs = Number.isFinite(target.time?.created) ? target.time.created : 0;
  return {
    goalId: target.targetID,
    originalSourceId: `goal:${target.targetID}`,
    policyVersion: policy.policyVersion,
    obligationId: "original_requirements",
    evidenceKind: "requirement_source",
    evidenceId: `goal:${target.targetID}`,
    executionId: `goal-record:${target.targetID}`,
    producerId: "host:goal-record",
    result: "PASS",
    recordedAt: new Date(createdMs).toISOString(),
    summary: `recorded objective: ${target.objective.slice(0, 500)}`,
  };
}

/**
 * Mint a design_assessment receipt only when existence, integrity, relevance and
 * the reasoned assessment all hold for THIS obligation.
 */
export function mintDesignAssessmentReceipts(input: {
  target: SessionGoal;
  policy: ResolvedZaicodeQualityPolicy;
  claims: readonly NonNullable<
    GoalCompletionVerificationOutput["quality"]
  >["obligations"][number][];
  workspaceRoot?: string;
  currentSourceFingerprint?: string;
}): ZaicodeQualityEvidenceReceipt[] {
  const receipts: ZaicodeQualityEvidenceReceipt[] = [];
  const seenDigests = new Set<string>();
  for (const claim of input.claims) {
    if (!DESIGN_OBLIGATIONS.has(claim.id) || !claim.artifactPath) continue;
    const obligationId = claim.id as "root_cause_research" | "alternative_evaluation" | "refinement";
    const disk = resolveArtifactOnDisk(claim.artifactPath, input.workspaceRoot);
    if (!disk.ok || disk.size < MIN_DESIGN_ARTIFACT_BYTES) continue;
    if (claim.artifactDigest && claim.artifactDigest.toLowerCase() !== disk.digest.toLowerCase()) {
      continue;
    }
    const assessmentText = (claim.evidence ?? "").trim();
    const assessment = assessDesignArtifact({
      artifactPath: disk.fullPath,
      obligationId,
      objective: input.target.objective,
      assessmentText,
    });
    if (!assessment.ok) continue;
    // The same document may support several obligations, but only when each one
    // passed its own relevance and reasoning check above (see `seenDigests`).
    if (seenDigests.has(`${disk.digest}:${obligationId}`)) continue;
    seenDigests.add(`${disk.digest}:${obligationId}`);
    receipts.push({
      goalId: input.target.targetID,
      policyVersion: input.policy.policyVersion,
      obligationId,
      evidenceKind: "design_assessment",
      evidenceId: claim.evidenceId ?? `artifact:${obligationId}:${disk.digest}`,
      executionId: `artifact:${disk.digest}:${obligationId}`,
      producerId: "host:artifact-verifier",
      artifactPath: disk.fullPath,
      artifactDigest: disk.digest,
      ...(input.currentSourceFingerprint
        ? { sourceFingerprint: input.currentSourceFingerprint }
        : {}),
      result: "PASS",
      recordedAt: new Date(disk.mtimeMs).toISOString(),
      summary: `${assessment.detail} (${assessmentText.slice(0, 240)})`,
    });
  }
  return receipts;
}
