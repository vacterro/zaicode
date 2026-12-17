/**
 * T-619 / SAIHANDOFF-25 Wave 2 & 7: SAIHANDOFF-grade automatic remediation
 * artifact synthesis and durable persistence.
 *
 * Reuses verified Quick3 wave reports and combined A3 artifacts already gated
 * by `validateZaicodeAuditArtifact`. Never invents severity, reproduction, or
 * evidence: missing details become explicit investigation requirements.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditAutopilotProject,
  ZaicodeDirectorHandoffArtifact,
  ZaicodeDirectorHandoffFinding,
  ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import type { Audited } from "./zaicodeAuditAutopilotPorts.js";

const SEVERITY_ORDER: Record<ZaicodeDirectorHandoffFinding["severity"], number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  UNSPECIFIED: 4,
};

const WAVE_ORDER: Record<string, number> = {
  core: 0,
  second: 1,
  performance: 2,
};

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeAtomic(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, filePath);
}

export function handoffsDirFor(storeRoot: string, autopilotId: string): string {
  return join(storeRoot, autopilotId, "handoffs");
}

/** True only when verified findings lack actionable synthesis that a Director model call would add. */
export function needsDirectorHandoffSynthesis(
  findings: readonly ZaicodeDirectorHandoffFinding[],
  combinedMarkdown: string | null,
): boolean {
  if (findings.length === 0) return false;
  // When verified combined markdown and structured findings already supply
  // concrete evidence and repair instructions, avoid spending an extra model
  // call purely to reformat them.
  const allHaveEvidenceAndFix = findings.every(
    (f) => f.evidence.length > 0 && f.requiredFixes.length > 0,
  );
  if (combinedMarkdown && combinedMarkdown.trim().length > 0 && allHaveEvidenceAndFix) {
    return false;
  }
  return !allHaveEvidenceAndFix;
}

export interface BuildDirectorSaihandoffInput {
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  evidence: Audited;
  auditCampaignId: string;
  auditRunId: string;
  auditedSourceIdentity: string;
  observedDeliverySourceIdentity: string;
  sourceDriftDetected: boolean;
  modelIdentity: string;
  policyVersion: string;
  policyFingerprint: string | null;
  originalGoal: string | null;
  goalGeneration: string | null;
  previousHandoff: ZaicodeDirectorHandoffArtifact | null;
  previousExecutorReplyRef: string | null;
  previousExecutorReplySummary: string | null;
  sourceDiffSummary: string | null;
  verificationReceipt: ZaicodeDirectorVerificationReceipt | null;
  saipenLayerRel: string | null;
  acceptanceCriteria: readonly string[];
  linkedWorkIds: readonly string[];
  sequenceNumber: number;
  synthesizedNotes?: string | null;
  at: string;
}

/** Sort verified findings deterministically by severity then wave dependency order. */
export function orderDirectorHandoffFindings(
  findings: readonly ZaicodeDirectorHandoffFinding[],
): ZaicodeDirectorHandoffFinding[] {
  return [...findings].sort((left, right) => {
    const sev = SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
    if (sev !== 0) return sev;
    const wave = (WAVE_ORDER[left.waveId] ?? 9) - (WAVE_ORDER[right.waveId] ?? 9);
    if (wave !== 0) return wave;
    return left.id.localeCompare(right.id);
  });
}

function renderSaihandoffMarkdown(
  input: BuildDirectorSaihandoffInput,
  orderedFindings: readonly ZaicodeDirectorHandoffFinding[],
  handoffId: string,
  artifactPath: string,
): string {
  const sections: string[] = [];
  const cleanWaves = Object.keys(input.evidence.waveArtifacts).filter(
    (waveId) => !orderedFindings.some((f) => f.waveId === waveId),
  );
  const allAffectedFiles = [...new Set(orderedFindings.flatMap((f) => f.affectedFiles))];
  const allAcceptanceTests = [
    ...new Set([
      ...orderedFindings.flatMap((f) => f.acceptanceTests),
      ...input.acceptanceCriteria,
    ]),
  ];

  sections.push(
    [
      `# AI DIRECTOR — SAIHANDOFF #${input.sequenceNumber}`,
      "",
      `- **Handoff ID:** ${handoffId}`,
      `- **Project:** ${input.project.projectName} (${input.project.workspaceKey})`,
      `- **Workspace:** ${input.project.workspacePath}`,
      `- **Director Campaign:** ${input.campaign.autopilotId}`,
      `- **Audit Campaign / Run:** ${input.auditCampaignId} / ${input.auditRunId}`,
      `- **Director Model:** ${input.modelIdentity}`,
      `- **Policy:** v${input.policyVersion} (fingerprint: ${input.policyFingerprint ?? "unrecorded"})`,
      `- **Audited Source Identity:** ${input.auditedSourceIdentity}`,
      `- **Generated At:** ${input.at}`,
    ].join("\n"),
  );

  // 1. MISSION
  const missionLines = [
    "## 1. MISSION",
    `Remediate ${orderedFindings.length} verified defect(s) found by independent A3/Quick3 audit run \`${input.auditRunId}\` on \`${input.project.projectName}\` and return objective verification receipts for re-audit.`,
  ];
  if (input.originalGoal) missionLines.push(`- **Original Goal:** ${input.originalGoal}`);
  if (input.goalGeneration) missionLines.push(`- **Goal Generation:** ${input.goalGeneration}`);
  sections.push(missionLines.join("\n"));

  // 2. VERIFIED BASELINE
  const baselineLines = [
    "## 2. VERIFIED BASELINE",
    `- **Audited Source Identity:** \`${input.auditedSourceIdentity}\``,
    `- **Delivery-Time Source Identity:** \`${input.observedDeliverySourceIdentity}\`${input.sourceDriftDetected ? " (**SOURCE DRIFT DETECTED — revalidate before editing**)" : " (matches audited revision)"}`,
    `- **Iteration:** ${input.project.iteration} (prior consecutive clean passes: ${input.project.consecutiveClean})`,
  ];
  if (input.verificationReceipt) {
    baselineLines.push(
      `- **Latest Verification Receipt:** tests=${String(input.verificationReceipt.testsPassed)}, build=${String(input.verificationReceipt.buildMatches)}, ticketTerminal=${String(input.verificationReceipt.ticketTerminal)}`,
    );
  }
  if (input.saipenLayerRel) {
    baselineLines.push(`- **Published SAIPEN Inbox Layer:** \`${input.saipenLayerRel}\``);
  }
  sections.push(baselineLines.join("\n"));

  // 3. WHAT CHANGED (only when prior iteration / executor reply / diff exists)
  if (input.previousHandoff || input.previousExecutorReplySummary || input.sourceDiffSummary) {
    const changedLines = ["## 3. WHAT CHANGED SINCE PREVIOUS ITERATION"];
    if (input.previousHandoff) {
      changedLines.push(
        `- **Previous Handoff:** ${input.previousHandoff.handoffId} (source \`${input.previousHandoff.sourceIdentity}\`, ${input.previousHandoff.findings.length} finding(s))`,
      );
    }
    if (input.previousExecutorReplySummary) {
      changedLines.push(
        `- **Previous Executor Handback (${input.previousExecutorReplyRef ?? "correlated reply"}):** ${input.previousExecutorReplySummary}`,
      );
    }
    if (input.sourceDiffSummary) {
      changedLines.push(`- **Verified Source Delta:**\n\`\`\`text\n${input.sourceDiffSummary}\n\`\`\``);
    }
    sections.push(changedLines.join("\n"));
  }

  // 4. PRESERVE
  const preserveLines = [
    "## 4. PRESERVE",
    "- Preserve existing passing functionality, canonical state owners, and single-writer boundaries.",
    "- Do not introduce parallel orchestrators, duplicate sessions, or bypass Host/SAIPEN gates.",
  ];
  if (cleanWaves.length > 0) {
    preserveLines.push(`- Clean audit waves with zero open defects in this run: ${cleanWaves.join(", ")}.`);
  }
  sections.push(preserveLines.join("\n"));

  // 5. CONFIRMED DEFECTS (real severities, files, evidence, reproduction or explicit investigation)
  const defectBlocks = orderedFindings.map((finding, idx) => {
    const lines = [
      `### ${idx + 1}. [${finding.severity}] ${finding.ticket}`,
      `- **Wave:** ${finding.waveId}${finding.classification ? ` (${finding.classification})` : ""}`,
      `- **Severity:** ${finding.severity}${finding.severity === "UNSPECIFIED" ? " (not declared in verified audit report; never defaulted to P1)" : ""}`,
      `- **Affected Files:** ${finding.affectedFiles.length > 0 ? finding.affectedFiles.map((f) => `\`${f}\``).join(", ") : "Not enumerated in audit wave — inspect source referenced in Evidence."}`,
      "- **Evidence:**",
      ...finding.evidence.map((e) => `  - ${e}`),
    ];
    if (finding.reproduction.length > 0) {
      lines.push("- **Reproduction:**", ...finding.reproduction.map((r) => `  - ${r}`));
    } else {
      lines.push(
        `- **Reproduction / Investigation Required:** ${finding.investigationRequired ?? "Audit report did not include explicit reproduction steps; verify defect directly against source before patching."}`,
      );
    }
    lines.push(
      "- **Required Implementation:**",
      ...finding.requiredFixes.map((fix) => `  - ${fix}`),
    );
    if (finding.acceptanceTests.length > 0) {
      lines.push(
        "- **Acceptance / Verification:**",
        ...finding.acceptanceTests.map((t) => `  - ${t}`),
      );
    }
    return lines.join("\n");
  });
  sections.push(["## 5. CONFIRMED DEFECTS", ...defectBlocks].join("\n\n"));

  // 6. EXECUTION ORDER
  const orderLines = [
    "## 6. EXECUTION ORDER",
    ...orderedFindings.map(
      (f, idx) => `${idx + 1}. [${f.severity}] ${f.ticket} (wave: ${f.waveId})`,
    ),
  ];
  sections.push(orderLines.join("\n"));

  // 7. REGRESSION MATRIX & ACCEPTANCE CRITERIA
  const regLines = ["## 7. REGRESSION MATRIX & ACCEPTANCE CRITERIA"];
  if (allAcceptanceTests.length > 0) {
    regLines.push(...allAcceptanceTests.map((t) => `- [ ] ${t}`));
  } else {
    regLines.push(
      "- [ ] Write RED regression failing on the confirmed defect(s), apply smallest safe fix, prove GREEN pass.",
    );
  }
  if (allAffectedFiles.length > 0) {
    regLines.push(`- **Scoped Files:** ${allAffectedFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  regLines.push("- [ ] Independent A3/Quick3 re-audit on the new source revision reports zero open defects.");
  sections.push(regLines.join("\n"));

  // 8. EXISTING WORK OWNERSHIP & SAFETY BOUNDARIES
  const safetyLines = [
    "## 8. EXISTING WORK OWNERSHIP & SAFETY BOUNDARIES",
    `- **Linked SAIPEN Work:** ${input.linkedWorkIds.length > 0 ? input.linkedWorkIds.join(", ") : "none explicitly tagged in audit tickets"}`,
    "- Do not edit the SAIPEN store (`.saipen/`) or historical evidence by hand; change SAIPEN state only through the `saipen` CLI.",
    "- Do not forge operator authority, do not terminate running user sessions, do not claim DONE without objective test receipts.",
    "- This handoff is automated AI Director supervision (`origin=agent_runtime`, `producerId=ai-director`), never human operator authority.",
  ];
  sections.push(safetyLines.join("\n"));

  // 9. FINAL HANDBACK CONTRACT
  sections.push(
    [
      "## 9. FINAL HANDBACK CONTRACT",
      "Return in this session:",
      "1. Exact files modified and new source HEAD / revision.",
      "2. RED/GREEN test commands executed and their real exit codes.",
      "3. Per-defect disposition (`FIXED`, `BLOCKED`, or `INVALIDATED` with proof).",
      "4. Any remaining blockers or operator decisions required.",
    ].join("\n"),
  );

  // 10. BLOCKERS AND UNKNOWNS
  const unknowns: string[] = [];
  if (input.sourceDriftDetected) {
    unknowns.push(
      `Source moved between audit (${input.auditedSourceIdentity}) and delivery (${input.observedDeliverySourceIdentity}); verify every finding still reproduces on current HEAD.`,
    );
  }
  for (const f of orderedFindings) {
    if (f.investigationRequired) unknowns.push(`${f.id}: ${f.investigationRequired}`);
  }
  if (input.synthesizedNotes?.trim()) {
    unknowns.push(`Director synthesis notes: ${input.synthesizedNotes.trim()}`);
  }
  if (unknowns.length > 0) {
    sections.push(["## 10. BLOCKERS AND UNKNOWNS", ...unknowns.map((u) => `- ${u}`)].join("\n"));
  }

  // 11. SOURCE IDENTITY & ARTIFACT REFERENCES
  const waveRefs = Object.entries(input.evidence.waveArtifacts).map(([waveId, sha]) => {
    const path = input.evidence.waveArtifactPaths[waveId];
    return `- Wave \`${waveId}\`: sha256 \`${sha}\`${path ? ` · path \`${path}\`` : ""}`;
  });
  sections.push(
    [
      "## 11. SOURCE IDENTITY & ARTIFACT REFERENCES",
      `- **Audited Source Identity:** \`${input.auditedSourceIdentity}\``,
      `- **Complete SAIHANDOFF Artifact:** \`${artifactPath}\``,
      `- **Combined A3 Report:** ${input.evidence.combinedArtifactPath ? `\`${input.evidence.combinedArtifactPath}\` · ` : ""}sha256 \`${input.evidence.combinedSha256}\``,
      ...waveRefs,
    ].join("\n"),
  );

  return `${sections.join("\n\n")}\n`;
}

export function nextDirectorHandoffSequence(storeRoot: string, autopilotId: string): number {
  const dir = handoffsDirFor(storeRoot, autopilotId);
  if (!existsSync(dir)) return 1;
  let maxSeq = 0;
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, entry), "utf8")) as { sequenceNumber?: unknown };
      if (typeof parsed.sequenceNumber === "number" && parsed.sequenceNumber > maxSeq) {
        maxSeq = parsed.sequenceNumber;
      }
    } catch {
      // Ignore unreadable files.
    }
  }
  return maxSeq + 1;
}

/** Construct a complete, verified SAIHANDOFF artifact object ready for durable persistence. */
export function buildDirectorSaihandoffArtifact(
  storeRoot: string,
  input: BuildDirectorSaihandoffInput,
): ZaicodeDirectorHandoffArtifact {
  const orderedFindings = orderDirectorHandoffFindings(
    input.evidence.verifiedFindings.length > 0
      ? input.evidence.verifiedFindings
      : input.evidence.findings.map((f) => ({
          id: `${f.waveId}:${f.ticket}`,
          waveId: f.waveId,
          ticket: f.ticket,
          severity: "UNSPECIFIED" as const,
          title: f.ticket,
          evidence: [`wave ${f.waveId}`, `finding ${f.ticket}`],
          affectedFiles: [],
          reproduction: [],
          requiredFixes: [`Verify and resolve ${f.ticket}`],
          acceptanceTests: [],
          classification: null,
          investigationRequired: "Audit report omitted structured fields; inspect source before patching.",
        })),
  );
  const runSlug = input.auditRunId.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 20) || "run";
  const seed = sha256Hex(
    `${input.campaign.autopilotId}|${input.project.workspaceKey}|${input.auditRunId}|${input.evidence.combinedSha256}`,
  ).slice(0, 8);
  const handoffId = `saihandoff-${String(input.sequenceNumber).padStart(3, "0")}-${runSlug}-${seed}`;
  const dir = handoffsDirFor(storeRoot, input.campaign.autopilotId);
  const artifactPath = join(dir, `${handoffId}.md`);
  const markdown = renderSaihandoffMarkdown(input, orderedFindings, handoffId, artifactPath);
  const contentSha256 = sha256Hex(markdown);
  const waveArtifacts: Record<string, { sha256: string; reportFile?: string | null }> = {};
  for (const [waveId, sha] of Object.entries(input.evidence.waveArtifacts)) {
    waveArtifacts[waveId] = {
      sha256: sha,
      reportFile: input.evidence.waveArtifactPaths[waveId] ?? null,
    };
  }
  return {
    schemaVersion: 1,
    handoffId,
    sequenceNumber: input.sequenceNumber,
    directorCampaignId: input.campaign.autopilotId,
    auditCampaignId: input.auditCampaignId,
    auditRunId: input.auditRunId,
    workspaceKey: input.project.workspaceKey,
    workspacePath: input.project.workspacePath,
    projectName: input.project.projectName,
    sourceIdentity: input.auditedSourceIdentity,
    observedDeliverySourceIdentity: input.observedDeliverySourceIdentity,
    previousSourceIdentity: input.previousHandoff?.sourceIdentity ?? null,
    sourceDriftDetected: input.sourceDriftDetected,
    modelIdentity: input.modelIdentity,
    policyVersion: input.policyVersion,
    policyFingerprint: input.policyFingerprint,
    goalIdentity: input.linkedWorkIds[0] ?? input.auditRunId,
    goalGeneration: input.goalGeneration,
    originalGoal: input.originalGoal,
    previousHandoffId: input.previousHandoff?.handoffId ?? null,
    previousExecutorReplyRef: input.previousExecutorReplyRef,
    previousExecutorReplySummary: input.previousExecutorReplySummary,
    combinedArtifactPath: input.evidence.combinedArtifactPath,
    combinedSha256: input.evidence.combinedSha256,
    waveArtifacts,
    findings: orderedFindings,
    linkedWorkIds: [...input.linkedWorkIds],
    deliveryState: "PREPARED",
    deliveryReason: null,
    lifecycleStage: "HANDOFF_VERIFIED",
    targetSessionId: null,
    hostCommandId: null,
    pendingInputId: null,
    feedbackId: null,
    modelInputCommitId: null,
    executorTurnId: null,
    executorResponseId: null,
    executorResponseSummary: null,
    reauditCampaignId: null,
    reauditOutcome: null,
    contentSha256,
    artifactPath,
    markdown,
    createdAt: input.at,
    updatedAt: input.at,
  };
}

/** Persist immutable markdown + mutable metadata record atomically. */
export function saveDirectorHandoffArtifact(
  storeRoot: string,
  artifact: ZaicodeDirectorHandoffArtifact,
): ZaicodeDirectorHandoffArtifact {
  const dir = handoffsDirFor(storeRoot, artifact.directorCampaignId);
  const mdPath = join(dir, `${artifact.handoffId}.md`);
  const jsonPath = join(dir, `${artifact.handoffId}.json`);
  const persisted: ZaicodeDirectorHandoffArtifact = {
    ...artifact,
    artifactPath: mdPath,
    lifecycleStage: artifact.lifecycleStage === "HANDOFF_VERIFIED" || artifact.lifecycleStage === "HANDOFF_CREATED"
      ? "HANDOFF_PERSISTED"
      : artifact.lifecycleStage,
  };
  if (!existsSync(mdPath)) {
    writeAtomic(mdPath, persisted.markdown);
  }
  writeAtomic(jsonPath, `${JSON.stringify(persisted, null, 2)}\n`);
  return persisted;
}

/** Update mutable lifecycle/delivery/re-audit metadata without touching immutable markdown. */
export function updateDirectorHandoffArtifact(
  storeRoot: string,
  autopilotId: string,
  handoffId: string,
  patch: Partial<
    Pick<
      ZaicodeDirectorHandoffArtifact,
      | "deliveryState"
      | "deliveryReason"
      | "lifecycleStage"
      | "targetSessionId"
      | "hostCommandId"
      | "pendingInputId"
      | "feedbackId"
      | "modelInputCommitId"
      | "executorTurnId"
      | "executorResponseId"
      | "executorResponseSummary"
      | "reauditCampaignId"
      | "reauditOutcome"
      | "updatedAt"
    >
  >,
): ZaicodeDirectorHandoffArtifact | null {
  const current = loadDirectorHandoffArtifact(storeRoot, autopilotId, handoffId);
  if (!current) return null;
  const next: ZaicodeDirectorHandoffArtifact = {
    ...current,
    ...patch,
    markdown: current.markdown,
    contentSha256: current.contentSha256,
    artifactPath: current.artifactPath,
  };
  const jsonPath = join(handoffsDirFor(storeRoot, autopilotId), `${handoffId}.json`);
  writeAtomic(jsonPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Load and digest-verify one persisted SAIHANDOFF artifact from disk. */
export function loadDirectorHandoffArtifact(
  storeRoot: string,
  autopilotId: string,
  handoffId: string,
): ZaicodeDirectorHandoffArtifact | null {
  if (!/^[A-Za-z0-9._-]+$/.test(handoffId)) return null;
  const dir = handoffsDirFor(storeRoot, autopilotId);
  const jsonPath = join(dir, `${handoffId}.json`);
  const mdPath = join(dir, `${handoffId}.md`);
  if (!existsSync(jsonPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as ZaicodeDirectorHandoffArtifact;
    if (!parsed || parsed.schemaVersion !== 1 || parsed.handoffId !== handoffId) return null;
    const markdown = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : parsed.markdown;
    if (typeof markdown !== "string" || sha256Hex(markdown) !== parsed.contentSha256) {
      return null;
    }
    return { ...parsed, markdown, artifactPath: existsSync(mdPath) ? mdPath : parsed.artifactPath };
  } catch {
    return null;
  }
}

/** List persisted SAIHANDOFF artifacts newest-first across one or more Director campaigns. */
export function listDirectorHandoffArtifacts(
  storeRoot: string,
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  options: { autopilotId?: string | null; workspaceKey?: string | null; limit?: number } = {},
): ZaicodeDirectorHandoffArtifact[] {
  const maxItems = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  const targets = options.autopilotId
    ? campaigns.filter((c) => c.autopilotId === options.autopilotId)
    : campaigns;
  const items: ZaicodeDirectorHandoffArtifact[] = [];
  for (const campaign of targets) {
    const dir = handoffsDirFor(storeRoot, campaign.autopilotId);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const handoffId = name.slice(0, -".json".length);
      const loaded = loadDirectorHandoffArtifact(storeRoot, campaign.autopilotId, handoffId);
      if (!loaded) continue;
      if (options.workspaceKey && loaded.workspaceKey !== options.workspaceKey) continue;
      items.push(loaded);
    }
  }
  items.sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) ||
      right.sequenceNumber - left.sequenceNumber ||
      right.handoffId.localeCompare(left.handoffId),
  );
  return items.slice(0, maxItems);
}
