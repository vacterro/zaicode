/**
 * T-650 QUALITY MAX: the effective quality policy and its mechanical completion
 * vocabulary.
 *
 * QUALITY > TIME is a product property, not a prompt sentence. Four levels are
 * durable, resolved per task/session/project/global (the same precedence the
 * rest of ZAICODE uses), and each level names the obligations a completion
 * claim must satisfy. A model may finish its response while the engineering
 * objective is still incomplete; this module is what makes that difference
 * machine-readable instead of a reviewer's opinion.
 *
 * It deliberately does NOT schedule work: the existing SAIPEN phases, Director,
 * AuditLoop and Host scheduler stay the authority. This is the policy shape
 * they consult.
 */
import { z } from "zod";

export const ZAICODE_QUALITY_LEVELS = [
  "FAST",
  "BALANCED",
  "QUALITY_FIRST",
  "QUALITY_MAX",
] as const;
export type ZaicodeQualityLevel = (typeof ZAICODE_QUALITY_LEVELS)[number];

export const ZAICODE_QUALITY_OBLIGATIONS = [
  "original_requirements",
  "root_cause_research",
  "alternative_evaluation",
  "implementation",
  "behavioral_verification",
  "independent_challenge",
  "refinement",
  "independent_final_acceptance",
] as const;
export type ZaicodeQualityObligation = (typeof ZAICODE_QUALITY_OBLIGATIONS)[number];

export const ZAICODE_QUALITY_OBLIGATION_STATUSES = [
  "REQUIRED",
  "SATISFIED",
  "FAILED",
  "NOT_APPLICABLE_WITH_JUSTIFICATION",
  "PENDING",
] as const;
export type ZaicodeQualityObligationStatus = (typeof ZAICODE_QUALITY_OBLIGATION_STATUSES)[number];

/** Contextual obligations that may be marked NOT_APPLICABLE_WITH_JUSTIFICATION when reviewed. */
export const ZAICODE_QUALITY_WAIVABLE_OBLIGATIONS: ReadonlySet<ZaicodeQualityObligation> = new Set([
  "alternative_evaluation",
  "refinement",
]);

export const ZAICODE_QUALITY_DEFAULT_LEVEL: ZaicodeQualityLevel = "QUALITY_MAX";
export const ZAICODE_QUALITY_DEFAULT_BUDGET_HOURS = 72;

export type ZaicodeQualityTaskKind = "engineering" | "maintenance" | "question";

export type ZaicodeQualityEvidenceKind =
  | "requirement_source"
  | "source_change"
  | "tool_execution"
  | "test_receipt"
  | "independent_review"
  | "independent_acceptance"
  | "design_assessment"
  | "artifact_file";

export interface ZaicodeQualityEvidenceReceipt {
  goalId?: string;
  originalSourceId?: string;
  policyVersion?: number;
  policySource?: ResolvedZaicodeQualityPolicy["source"];
  obligationId: ZaicodeQualityObligation;
  evidenceKind: ZaicodeQualityEvidenceKind;
  evidenceId: string;
  executionId?: string;
  producerId: string;
  reviewerRole?: "executor" | "independent_challenger" | "director_audit";
  sourceFingerprint?: string;
  artifactPath?: string;
  artifactDigest?: string;
  exitCode?: number;
  result: "PASS" | "FAIL" | "APPROVED" | "REJECTED" | "NOT_APPLICABLE";
  recordedAt: string;
  requirementIds?: readonly string[];
  summary?: string;
}

export * from "./zaicode-quality-budget.js";

/**
 * What each level owes. FAST is a question, not engineering: it must not be
 * forced through expensive phases. QUALITY_MAX is the substantive engineering
 * default and demands every obligation.
 */
const OBLIGATIONS_BY_LEVEL: Record<ZaicodeQualityLevel, readonly ZaicodeQualityObligation[]> = {
  FAST: ["implementation"],
  BALANCED: ["implementation", "behavioral_verification"],
  QUALITY_FIRST: [
    "original_requirements",
    "implementation",
    "behavioral_verification",
    "independent_challenge",
  ],
  QUALITY_MAX: ZAICODE_QUALITY_OBLIGATIONS,
};

/** The obligations only an independent reviewer can satisfy. */
export const ZAICODE_QUALITY_INDEPENDENT_OBLIGATIONS: ReadonlySet<ZaicodeQualityObligation> = new Set([
  "independent_challenge",
  "independent_final_acceptance",
]);

/**
 * T-813: `independentReview: false` is the operator's REV OFF for the project.
 * Without it an "off" reviewer was still spawned, because every QUALITY_FIRST /
 * QUALITY_MAX completion owed an independent challenge.
 */
export function requiredZaicodeQualityObligations(
  level: ZaicodeQualityLevel,
  options: { independentReview?: boolean } = {},
): readonly ZaicodeQualityObligation[] {
  const all = OBLIGATIONS_BY_LEVEL[level];
  return options.independentReview === false
    ? all.filter((obligation) => !ZAICODE_QUALITY_INDEPENDENT_OBLIGATIONS.has(obligation))
    : all;
}

export interface ZaicodeQualityCompletionVerdict {
  /** True only when every obligation this level requires is present. */
  complete: boolean;
  required: readonly ZaicodeQualityObligation[];
  missing: readonly ZaicodeQualityObligation[];
}

/**
 * The mechanical gate. A narrow green test cannot satisfy a broader level: the
 * verdict names exactly which obligations are missing, so "DONE" without
 * runtime evidence or independent challenge is INCOMPLETE, not accepted.
 */
export function evaluateZaicodeQualityCompletion(input: {
  level: ZaicodeQualityLevel;
  completed: readonly ZaicodeQualityObligation[];
  independentReview?: boolean;
}): ZaicodeQualityCompletionVerdict {
  const required = requiredZaicodeQualityObligations(input.level, {
    independentReview: input.independentReview,
  });
  const done = new Set(input.completed);
  const missing = required.filter((obligation) => !done.has(obligation));
  return { complete: missing.length === 0, required, missing };
}

/** The default level for a task kind; simple questions stay lightweight. */
export function defaultZaicodeQualityLevelForTaskKind(
  kind: ZaicodeQualityTaskKind,
): ZaicodeQualityLevel {
  if (kind === "question") return "FAST";
  if (kind === "maintenance") return "BALANCED";
  return "QUALITY_MAX";
}

const ENGINEERING_ACTION_RE =
  /\b(fix|implement|build|refactor|repair|patch|create|add|remove|delete|update|migrate|optimize|debug|investigate|audit|verify|test|handoff|sai|ticket|t-\d+|bug|error|crash|hang|leak|rebuild|cc)\b|\/goal|исправ|почин|сделай|убери|добав|реши|перепиш|проверь|paranda|lisa|eemalda|ehita/i;
const QUESTION_LEAD_RE =
  /^\s*(what|why|how|where|when|who|which|explain|describe|summarize|list|show|can you explain|does|is|are|что|как|почему|где|объясни|расскажи|покажи|mis|kuidas|miks|kus|selgita)\b/i;
const MAINTENANCE_ONLY_RE =
  /^\s*(format|lint|bump version|update readme|chore|typo|clean up comments)\b/i;

/**
 * Deterministic task-kind classification so substantive engineering defaults to
 * QUALITY_MAX while ordinary short read-only questions stay lightweight (FAST).
 */
export function classifyZaicodeTaskKind(
  objective?: string | null,
): ZaicodeQualityTaskKind {
  const text = (objective ?? "").trim();
  if (!text) return "engineering";
  if (MAINTENANCE_ONLY_RE.test(text) && !ENGINEERING_ACTION_RE.test(text)) {
    return "maintenance";
  }
  if (
    text.length <= 240 &&
    !text.includes("\n") &&
    !ENGINEERING_ACTION_RE.test(text) &&
    (text.endsWith("?") || QUESTION_LEAD_RE.test(text))
  ) {
    return "question";
  }
  return "engineering";
}

export const ZAICODE_QUALITY_BUDGET_PRESETS_HOURS = [12, 24, 72, 168] as const;
export type ZaicodeQualityBudgetPresetHours = (typeof ZAICODE_QUALITY_BUDGET_PRESETS_HOURS)[number];

/** A ceiling no setting can raise: an allowance, not an invitation to spin. */
export const ZAICODE_QUALITY_MAX_CONTINUATIONS = 100_000;
/** Assumed useful cadence for deriving a continuation allowance from hours. */
const CONTINUATIONS_PER_HOUR = 6;

/**
 * Replace the fixed 20-continuation ceiling. A 72-hour authorized campaign gets
 * an allowance derived from its hours, so it cannot silently terminate at an
 * unrelated constant. An explicit limit is respected (bounded), and the result
 * is only an allowance: verified convergence still stops early.
 */
export function deriveZaicodeQualityContinuationBudget(input: {
  hours: number;
  explicitLimit?: number;
}): number {
  if (
    typeof input.explicitLimit === "number" &&
    Number.isFinite(input.explicitLimit) &&
    input.explicitLimit > 0
  ) {
    return Math.max(1, Math.min(ZAICODE_QUALITY_MAX_CONTINUATIONS, Math.trunc(input.explicitLimit)));
  }
  const hours =
    Number.isFinite(input.hours) && input.hours > 0
      ? Math.min(24 * 365, input.hours)
      : 1;
  return Math.min(
    ZAICODE_QUALITY_MAX_CONTINUATIONS,
    Math.max(20, Math.ceil(hours * CONTINUATIONS_PER_HOUR)),
  );
}

export const zaicodeQualityPolicyEntrySchema = z
  .object({
    level: z.enum(ZAICODE_QUALITY_LEVELS),
    budgetHours: z.number().int().min(1).max(24 * 365).optional(),
  })
  .strict();
export type ZaicodeQualityPolicyEntry = z.infer<typeof zaicodeQualityPolicyEntrySchema>;

export const zaicodeQualityPolicySnapshotSchema = z
  .object({
    version: z.literal(1),
    global: zaicodeQualityPolicyEntrySchema,
    projects: z.record(z.string(), zaicodeQualityPolicyEntrySchema),
    sessions: z.record(z.string(), zaicodeQualityPolicyEntrySchema),
    tasks: z.record(z.string(), zaicodeQualityPolicyEntrySchema),
  })
  .strict();
export type ZaicodeQualityPolicySnapshot = z.infer<typeof zaicodeQualityPolicySnapshotSchema>;

export const ZAICODE_QUALITY_POLICY_VERSION = 1;

/**
 * T-654/T-650 §20: when a strategy keeps failing, doing the same thing again is
 * not progress. The ladder below is the documented change-of-strategy order; the
 * gate walks it by counting CONSECUTIVE quality demotions for the same target
 * from the persisted verification timeline (durable, no new store).
 */
export const ZAICODE_QUALITY_ESCALATION_LADDER = [
  "narrow_repro",
  "better_evidence",
  "alternative_solution",
  "independent_review",
  "decompose",
] as const;
export type ZaicodeQualityEscalationStep = (typeof ZAICODE_QUALITY_ESCALATION_LADDER)[number];

export const ZAICODE_QUALITY_ESCALATION_HINTS: Record<ZaicodeQualityEscalationStep, string> = {
  narrow_repro: "reproduce the failure more narrowly",
  better_evidence: "gather better evidence before retrying",
  alternative_solution: "evaluate a different solution",
  independent_review: "invoke an independent review",
  decompose: "decompose the remainder into smaller verifiable tasks",
};

export function zaicodeQualityEscalationFor(input: {
  consecutiveDemotions: number;
}): ZaicodeQualityEscalationStep {
  const demotions = Number.isFinite(input.consecutiveDemotions)
    ? Math.max(1, Math.trunc(input.consecutiveDemotions))
    : 1;
  const index = Math.min(demotions, ZAICODE_QUALITY_ESCALATION_LADDER.length) - 1;
  return ZAICODE_QUALITY_ESCALATION_LADDER[index]!;
}

export interface ZaicodeQualityEscalationPlan {
  step: ZaicodeQualityEscalationStep;
  hint: string;
  consecutiveDemotions: number;
  exhausted: boolean;
}

/**
 * Walk the strategy ladder and explicitly detect exhaustion once all authorized
 * strategies have been tried without resolving the gap (never repeat forever).
 */
export function planZaicodeQualityEscalation(input: {
  consecutiveDemotions: number;
}): ZaicodeQualityEscalationPlan {
  const demotions = Number.isFinite(input.consecutiveDemotions)
    ? Math.max(1, Math.trunc(input.consecutiveDemotions))
    : 1;
  const step = zaicodeQualityEscalationFor({ consecutiveDemotions: demotions });
  return {
    step,
    hint: ZAICODE_QUALITY_ESCALATION_HINTS[step],
    consecutiveDemotions: demotions,
    exhausted: demotions > ZAICODE_QUALITY_ESCALATION_LADDER.length,
  };
}

/**
 * T-650: read the durable quality policy out of the operator's private
 * settings document. The same document already carries the Auto Retry mirror;
 * an unreadable or absent policy is `null` (the legacy continuation ceiling),
 * never a silent QUALITY_MAX.
 */
export function parseZaicodePrivateSettingsQualitySnapshot(
  document: unknown,
): ZaicodeQualityPolicySnapshot | null {
  if (!document || typeof document !== "object" || Array.isArray(document)) return null;
  const settings = (document as { settings?: unknown }).settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
  const rawPrefs = (settings as Record<string, unknown>)["zaicode-ui-prefs-v1"];
  let prefs: Record<string, unknown>;
  try {
    prefs =
      typeof rawPrefs === "string"
        ? (JSON.parse(rawPrefs) as Record<string, unknown>)
        : ((rawPrefs ?? {}) as Record<string, unknown>);
  } catch {
    return null;
  }
  const parsed = zaicodeQualityPolicySnapshotSchema.safeParse(prefs.qualityPolicy);
  return parsed.success ? parsed.data : null;
}

export interface ResolvedZaicodeQualityPolicy {
  level: ZaicodeQualityLevel;
  budgetHours: number;
  /** Which override decided it; `default` means no durable policy existed. */
  source: "task" | "session" | "project" | "global" | "default";
  /** Effective policy identity: a verdict can name the policy it was judged by. */
  policyVersion: number;
  /**
   * T-813: false when the operator turned the project's independent Reviewer
   * (REV) OFF: no challenger runs and the independent obligations are not owed.
   * Absent means on.
   */
  independentReview?: boolean;
}

/**
 * Same precedence as every other ZAICODE override: the narrowest durable entry
 * wins. A missing snapshot is the product default (QUALITY_MAX for substantive
 * engineering), never an accidental FAST.
 */
export function resolveZaicodeQualityPolicy(input: {
  policy?: ZaicodeQualityPolicySnapshot | null;
  projectKey?: string | null;
  sessionId?: string | null;
  taskKey?: string | null;
  taskKind?: ZaicodeQualityTaskKind;
  objective?: string | null;
  fallback?: { level: ZaicodeQualityLevel; budgetHours?: number };
}): ResolvedZaicodeQualityPolicy {
  const policy = input.policy ?? null;
  const inferredKind =
    input.taskKind ?? (input.objective !== undefined ? classifyZaicodeTaskKind(input.objective) : "engineering");
  const defaultLevel = defaultZaicodeQualityLevelForTaskKind(inferredKind);
  const fallback = input.fallback ?? {
    level: defaultLevel,
    budgetHours: defaultLevel === "FAST" ? 1 : ZAICODE_QUALITY_DEFAULT_BUDGET_HOURS,
  };
  const pick = (
    entry: ZaicodeQualityPolicyEntry | undefined,
    source: ResolvedZaicodeQualityPolicy["source"],
  ): ResolvedZaicodeQualityPolicy | null =>
    entry
      ? {
          level: entry.level,
          // A narrow override decides the LEVEL; an omitted budget inherits the
          // global one, so a FAST task override does not silently reset a 12h
          // campaign to the fallback.
          budgetHours:
            entry.budgetHours ??
            policy?.global.budgetHours ??
            fallback.budgetHours ??
            ZAICODE_QUALITY_DEFAULT_BUDGET_HOURS,
          source,
          policyVersion: policy?.version ?? ZAICODE_QUALITY_POLICY_VERSION,
        }
      : null;
  const ordered: Array<[ZaicodeQualityPolicyEntry | undefined, ResolvedZaicodeQualityPolicy["source"]]> = [
    [input.taskKey ? policy?.tasks[input.taskKey] : undefined, "task"],
    [input.sessionId ? policy?.sessions[input.sessionId] : undefined, "session"],
    [input.projectKey ? policy?.projects[input.projectKey] : undefined, "project"],
    [policy?.global, "global"],
  ];
  for (const [entry, source] of ordered) {
    const resolved = pick(entry, source);
    if (resolved) return resolved;
  }
  return {
    level: fallback.level,
    budgetHours: fallback.budgetHours ?? ZAICODE_QUALITY_DEFAULT_BUDGET_HOURS,
    source: "default",
    policyVersion: ZAICODE_QUALITY_POLICY_VERSION,
  };
}
