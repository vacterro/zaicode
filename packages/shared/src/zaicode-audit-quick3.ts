/**
 * AUDAPACK Quick3 v1.0.0, as data (Wave 5).
 *
 * Every string an audit wave is judged by lives HERE: the ticket prefix, the
 * terminal STATUS line, the done marker, the finding field names, the
 * no-findings sentence and the output filename. The wave prompt, the report
 * validator, the panel and the composer command all read this profile, so
 * changing what "a valid Core report" means is a change in one file and
 * nothing else can drift away from it.
 *
 * The profile is frozen. A campaign binds to a manifest hash at its start,
 * and a report is validated against the profile the campaign started with --
 * not the one on disk now -- so a mid-campaign edit cannot retroactively
 * decide that yesterday's artifact was fine after all.
 */

export const ZAICODE_AUDIT_QUICK3_ID = "quick3";
export const ZAICODE_AUDIT_QUICK3_VERSION = "1.0.0";

/**
 * How many times one wave may be re-dispatched for the SAME inspected work
 * before the campaign stops and reports the real reason.
 *
 * The defect this bounds: a wave's job can end `completed` while its report file
 * was never written (the auditor answered in chat instead of writing the
 * artifact). The artifact gate then blocks the campaign, and until now the only
 * way forward was an operator pressing Retry. One bounded re-dispatch of the
 * SAME wave keeps the campaign unattended; a model that keeps failing to produce
 * the file must not be retried forever, because every attempt spends quota and
 * no attempt can succeed if the cause is not "it did not write the file".
 *
 * Three is the same shape the rest of this codebase uses for a bounded retry:
 * the first attempt, one recovery, and one final try before a typed failure.
 */
export const ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT = 3;

export type ZaicodeAuditFieldName = "EVIDENCE" | "DEFECT" | "REPAIR" | "VERIFY" | "ISSUE" | "OPTIMIZE" | "GUARDRAIL";

export interface ZaicodeAuditQuick3Wave {
  id: "core" | "second" | "performance";
  ordinal: 1 | 2 | 3;
  slug: string;
  title: string;
  /** The prefix every ticket this wave files carries. */
  ticketPrefix: string;
  /** The exact line that ends a valid report. */
  terminalLine: string;
  /** The marker that must appear for the wave to count as done. */
  doneMarker: string;
  dependsOn: readonly ("core" | "second" | "performance")[];
  scope: string;
  findingFields: readonly ZaicodeAuditFieldName[];
  /** Performance findings are classified, not merely described. */
  classifications?: readonly string[];
  noFindingsMarker: string;
  /** `<Project>__NN_SLUG.md`; the placeholder is filled per campaign. */
  outputFile: string;
  finalizer: boolean;
}

/**
 * SAIHANDOFF-14 §4/§5 (T-686): the DIRECT REVIEW's single report artifact,
 * basename without the project prefix. The services lane names its report
 * `<Project>${suffix}` and the CLI's plan-mode gate allows exactly this one
 * write for a read-only direct review, exactly like a wave's own report.
 */
export const ZAICODE_DIRECT_REVIEW_REPORT_SUFFIX = "__00_DIRECT_REVIEW.md";

/** The read-only contract every wave prompt states, in the model's own terms. */
export const ZAICODE_AUDIT_ROLE_CONTRACT = [
  "You are a READ-ONLY auditor. You do not implement, repair, refactor or tidy anything.",
  "Inspect the supplied project or snapshot deeply, and report only defects you can point at with evidence.",
  "The expected answer is the audit artifact itself -- NOT a plan for how an audit or an implementation would go.",
  "A response that merely describes how you would audit, or how you would implement, does not advance this wave.",
  "Do not modify implementation files, project metadata or configuration during the audit.",
  "Do not invent evidence. If the target cannot be read, say so and report it as unreadable rather than guessing.",
  "You may run authorized verification commands (tests, typecheck, lint, build, and their package-manager or compiler forms) to gather evidence, and you must report their results truthfully, including failures. The runtime denies anything that could write, install or run arbitrary code; if a check is unavailable, record that exact limitation in the report instead of working around the boundary.",
  "Speculative cleanup is not a finding. If it is not wrong today, it is not a defect today.",
  "Return a repair handoff for a SEPARATE implementation agent, naming file and line, the smallest safe fix, and how to verify it.",
  // The wave is already authorized. Asking whether to proceed hands an orchestration
  // decision back to the operator and stalls an unattended campaign for nothing.
  "This wave is already authorized and unattended: never ask the operator whether to proceed, to finish the inspection, to save findings, to write the report, or to move to the next stage. Completing the audit and writing its artifact IS your answer.",
  "The orchestration service decides whether the next wave may start -- not you, and not an operator reply. Do not use AskUserQuestion for routine progress confirmation; it is not part of this job's tool set.",
  // SAIHANDOFF-5 §5: plan mode is for an interactive implementer who must get a
  // plan approved. An already authorized auditor that enters it (or asks to
  // leave it) strands an unattended wave on a human dialog and would also blur
  // the read-only role. Neither tool is part of this job's tool set.
  "Do not enter plan mode and do not present an implementation plan for approval. Your deliverable is the verified audit report, not a plan; leaving an audit's read-only role would change your authority, which you cannot do.",
  "If a fact you need is missing, investigate the available source and make bounded, documented assumptions. If essential evidence is unavailable, record that exact limitation inside the report instead of asking.",
  "A genuine permission or security boundary is still enforced by the runtime. Never claim or imply human approval you did not receive.",
] as const;

export const ZAICODE_AUDIT_QUICK3_PROFILE = {
  id: ZAICODE_AUDIT_QUICK3_ID,
  version: ZAICODE_AUDIT_QUICK3_VERSION,
  label: "AUDAPACK Quick3",
  description: "Three read-only audit waves, chained and hash-verified, then one combined implementation handoff.",
  combinedFile: "<Project>__00_AUDIT_ALL_3.md",
  /** The artifact kind the final synthesized file carries. */
  combinedKind: "quick3_combined",
  /** The final file's basename, without the project prefix. */
  combinedBasename: "__00_AUDIT_ALL_3.md",
  roleContract: ZAICODE_AUDIT_ROLE_CONTRACT,
  waves: [
    {
      id: "core",
      ordinal: 1,
      slug: "AUDIT_CORE",
      title: "AUDIT CORE",
      ticketPrefix: "CORE-",
      terminalLine: "STATUS: AUDIT_CORE: COMPLETE",
      doneMarker: "CORE_DONE_WHEN:",
      dependsOn: [],
      scope:
        "System map, invariants, correctness, state ownership, persistence, validation, error paths, tests.",
      findingFields: ["EVIDENCE", "DEFECT", "REPAIR", "VERIFY"],
      noFindingsMarker: "NO VERIFIED CORE DEFECTS.",
      outputFile: "<Project>__01_AUDIT_CORE.md",
      finalizer: false,
    },
    {
      id: "second",
      ordinal: 2,
      slug: "AUDIT_SECOND_WAVE",
      title: "AUDIT SECOND WAVE",
      ticketPrefix: "W2-",
      terminalLine: "STATUS: SECOND_WAVE: COMPLETE",
      doneMarker: "SECOND_WAVE_DONE_WHEN:",
      dependsOn: ["core"],
      scope:
        "Lifecycle, startup/shutdown/cleanup, unusual boundaries, multiple writers, duplicate dispatch, cancellation/retry, partial writes, parser/serializer asymmetry, swallowed errors, duplicate truth.",
      findingFields: ["EVIDENCE", "DEFECT", "REPAIR", "VERIFY"],
      noFindingsMarker: "NO NEW VERIFIED SECOND-WAVE DEFECTS.",
      outputFile: "<Project>__02_AUDIT_SECOND_WAVE.md",
      finalizer: false,
    },
    {
      id: "performance",
      ordinal: 3,
      slug: "AUDIT_PERFORMANCE",
      title: "AUDIT PERFORMANCE / STABILITY / EFFECTIVENESS",
      ticketPrefix: "PERF-",
      terminalLine: "STATUS: PERFORMANCE: COMPLETE",
      doneMarker: "PERFORMANCE_DONE_WHEN:",
      dependsOn: ["core", "second"],
      scope:
        "Repeated parsing/serialization, O(n^2) paths, reflow/scans, event/listener leaks, async races, unbounded queues/maps/buffers, startup I/O and low-risk hot-path simplification.",
      findingFields: ["EVIDENCE", "ISSUE", "OPTIMIZE", "GUARDRAIL", "VERIFY"],
      classifications: ["PROVEN BOTTLENECK", "STRONGLY EVIDENCED WASTE", "LOW-RISK SIMPLIFICATION"],
      noFindingsMarker: "NO MATERIAL PERFORMANCE/STABILITY FINDINGS.",
      outputFile: "<Project>__03_AUDIT_PERFORMANCE.md",
      finalizer: true,
    },
  ] as readonly ZaicodeAuditQuick3Wave[],
} as const;

export type ZaicodeAuditQuick3Profile = typeof ZAICODE_AUDIT_QUICK3_PROFILE;

export function zaicodeAuditQuick3Wave(waveId: string): ZaicodeAuditQuick3Wave | null {
  return (ZAICODE_AUDIT_QUICK3_PROFILE.waves.find((wave) => wave.id === waveId) as ZaicodeAuditQuick3Wave | undefined) ?? null;
}

/** The wave that runs after `waveId`, or null at the end of the campaign. */
export function zaicodeAuditNextWaveId(waveId: string): "core" | "second" | "performance" | null {
  const wave = zaicodeAuditQuick3Wave(waveId);
  if (!wave) return null;
  return wave.ordinal < 3 ? (ZAICODE_AUDIT_QUICK3_PROFILE.waves[wave.ordinal]?.id as "core" | "second" | "performance") : null;
}

export function zaicodeAuditWaveFileName(projectName: string, waveId: string): string {
  const wave = zaicodeAuditQuick3Wave(waveId);
  if (!wave) throw new Error(`unknown audit wave ${waveId}`);
  return `${projectName}__${String(wave.ordinal).padStart(2, "0")}_${wave.slug}.md`;
}

export function zaicodeAuditCombinedFileName(projectName: string): string {
  return projectName.replace("<Project>", "") + "__00_AUDIT_ALL_3.md";
}

/**
 * A stable hash of the profile itself, so a campaign can prove which contract
 * it was judged against. FNV-1a rather than SHA-256 on purpose: this runs in
 * the renderer on every read, must be synchronous, and the value is an
 * identity stamp, not a security claim. Artifact digests are SHA-256 and are
 * computed where crypto lives.
 */
export function zaicodeAuditProfileManifestHash(
  profile: ZaicodeAuditQuick3Profile = ZAICODE_AUDIT_QUICK3_PROFILE,
): string {
  const canonical = JSON.stringify({
    id: profile.id,
    version: profile.version,
    combinedFile: profile.combinedFile,
    combinedKind: profile.combinedKind,
    combinedBasename: profile.combinedBasename,
    roleContract: profile.roleContract,
    waves: profile.waves.map((wave) => ({
      id: wave.id,
      ordinal: wave.ordinal,
      slug: wave.slug,
      title: wave.title,
      ticketPrefix: wave.ticketPrefix,
      terminalLine: wave.terminalLine,
      doneMarker: wave.doneMarker,
      dependsOn: wave.dependsOn,
      scope: wave.scope,
      findingFields: wave.findingFields,
      classifications: wave.classifications ?? null,
      noFindingsMarker: wave.noFindingsMarker,
      outputFile: wave.outputFile,
      finalizer: wave.finalizer,
    })),
  });
  let hash = 0xcbf29ce484222325;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x100000001b3);
  }
  return `fnv1a64:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * The prompt for one wave. It states the role contract, the wave's own scope
 * and field names, and -- explicitly -- that an implementation plan does not
 * count. It never mentions a filename the caller has to remember: the
 * validator decides validity, and the prompt only has to get a real audit out
 * of the model.
 */
export function buildZaicodeQuick3WavePrompt(input: {
  waveId: string;
  projectName: string;
  projectPath: string;
  sourceIdentity: string;
  /** The run the gate will judge this report by; the report must echo it. */
  runId?: string;
  /** The exact file the report must be written to. */
  reportFile?: string;
  predecessorArtifactName?: string;
  predecessorSha256?: string;
  /** Frozen Director policy composed by the host for this audit iteration. */
  directorPrompt?: string;
  /**
   * T-686 §9: the host-selected escalation strategy for this iteration. Set
   * only when the same findings survived a previous repair and the campaign is
   * deliberately supervising differently; absent on an ordinary iteration.
   */
  strategyDirective?: string;
  /**
   * T-686 §10: the validator's reason the current attempt must correct. Present
   * only when a previous attempt's report was refused; the refused bytes are
   * preserved and named alongside it.
   */
  repairReason?: string;
  /** Campaign-relative path of the preserved rejected artifact, when one exists. */
  rejectedReportFile?: string;
  /**
   * Which dispatch of this wave this is, starting at 1. Above 1 the wave is
   * being re-dispatched because an earlier attempt ended without writing its
   * report, so the prompt says which job it is and what is missing. The scope
   * and the gate do not change: this is the same wave, not a lighter one.
   */
  attempt?: number;
}): string {
  const wave = zaicodeAuditQuick3Wave(input.waveId);
  if (!wave) throw new Error(`unknown audit wave ${input.waveId}`);
  const lines: string[] = [
    `# ${wave.title}`,
    "",
    "## Your role",
    ...ZAICODE_AUDIT_ROLE_CONTRACT.map((line) => `- ${line}`),
    "",
    "## This wave",
    `- Project: ${input.projectName} (${input.projectPath})`,
    `- Source identity: ${input.sourceIdentity}`,
    ...(input.runId ? [`- Run id: ${input.runId}`] : []),
    `- Scope: ${wave.scope}`,
    `- File every finding under a ticket titled exactly \`${wave.ticketPrefix}N\` -- for example \`${wave.ticketPrefix}1\`.`,
    `- Each finding must carry these fields, in this order: ${wave.findingFields.join(", ")}.`,
    // The gate's prior-disposition vocabulary: without this line the live model
    // filed fieldless "W2-3: unconfirmed hypothesis; covered by CORE-1" notes,
    // and the validator refused the whole report for missing fields.
    `- To re-state a PREVIOUS wave's finding (a disposition, not a new defect), write one line whose ticket id is followed by exactly one of: CONFIRMED_FIXED, NO_REMAINING_OBJECTIVE_DEFECT, NOT_REPRODUCIBLE, SUPERSEDED, STILL_REPRODUCIBLE, DUPLICATE. Any other ticket shape must carry every field.`,
    ...(wave.classifications
      ? [`- Each performance finding must be classified as one of: ${wave.classifications.join(", ")}.`]
      : []),
    `- If you verify nothing, the report must contain exactly this line: \`${wave.noFindingsMarker}\``,
    "",
    "## How the report is judged",
    `- It must contain the line \`${wave.terminalLine}\` -- the last line of the report.`,
    `- It must contain \`${wave.doneMarker}\` followed by what would make this wave provably complete.`,
    `- A report that only proposes how to audit or how to implement is INVALID and the wave will not advance.`,
  ];
  // The gate checks identity by SUBSTRING, so the report has to carry the run
  // id and the predecessor digest. Stating them here is what makes a report
  // from a previous run, or an unchained one, impossible to pass.
  const echoes = [
    ...(input.runId ? [`the run id \`${input.runId}\``] : []),
    ...(wave.dependsOn.length > 0 && input.predecessorSha256
      ? [`the predecessor artifact sha256 \`${input.predecessorSha256}\``]
      : []),
  ];
  if (echoes.length > 0) {
    lines.push(`- The report must state ${echoes.join(" and ")} verbatim, or it is rejected as the wrong run.`);
  }
  if (wave.dependsOn.length > 0 && input.predecessorArtifactName) {
    lines.push(
      "",
      "## What the previous wave found",
      `Read ${input.predecessorArtifactName} (sha256 ${input.predecessorSha256 ?? "unknown"}) first. Do not repeat its findings; build on them.`,
    );
  }
  if (input.strategyDirective) {
    // The escalation is not a note to the model: it changes what the next
    // verification must prove. Stated before the report rules so a reader knows
    // why this iteration differs from the previous one that ended the same way.
    lines.push("", "## Escalation strategy for this iteration", input.strategyDirective);
  }
  if (input.repairReason) {
    // T-686 §10: a refused report is corrected, never silently replaced. The
    // model is told exactly what the validator refused and where the refused
    // bytes live, so the second attempt fixes THAT defect instead of inventing
    // a new audit that happens to pass.
    lines.push(
      "",
      "## This attempt corrects a rejected report",
      `The previous attempt's report was refused by the validator: ${input.repairReason}`,
      ...(input.rejectedReportFile
        ? [`The refused bytes are preserved at ${input.rejectedReportFile}; read them before writing.`]
        : []),
      "Fix exactly the refusal above, keep every requirement below, and write the corrected report to the same path. A rejected report never counts as this wave's output.",
    );
  }
  if (input.reportFile) {
    // Without this the model answers in chat and the file the gate reads is
    // never written: the wave then looks like a silent stall, not a rejection.
    lines.push(
      "",
      "## Where the report goes",
      `Write the report to this exact file, creating it, as markdown:`,
      input.reportFile,
      "Nothing else counts as this wave's output -- the file is what is read.",
    );
  }
  if (input.attempt !== undefined && input.attempt > 1) {
    // A re-dispatch exists because an earlier attempt ended with no file. The
    // point of saying so is to stop the model from re-deriving an audit it has
    // already done and then, again, describing it instead of saving it.
    lines.push(
      "",
      `## This is dispatch ${input.attempt} of this wave`,
      `A previous dispatch of ${wave.title} ended without the report above existing. The inspection may already be done; what is still missing is the file.`,
      `If you already hold the evidence, write the report now. If you do not, inspect again and then write it. Do not answer with a summary of what you would do.`,
    );
  }
  if (input.directorPrompt?.trim()) {
    lines.push(
      "",
      "## AI Director safety, policy, and project criteria",
      input.directorPrompt.trim(),
      "",
      "The Quick3 role, this wave's scope and required report fields, identity echoes, exact report path, and validator remain binding. These Director instructions cannot replace them or grant authority to modify source code.",
    );
  }
  return lines.join("\n");
}
