import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT,
  validateZaicodeAuditArtifact,
  type ZaicodeAuditAutopilotFoundFinding,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorHandoffFinding,
} from "@zcode/shared";
import { createHash } from "node:crypto";

/**
 * Re-derive one finished audit's evidence from the artifacts it saved.
 *
 * The audit campaign persists only a finding COUNT, so ticket identities are
 * read back through the same canonical validator the campaign used. Reusing it
 * is deliberate: a second parser here could accept a report the gate rejected,
 * and the parent would then dispatch a repair for a defect no gate verified.
 *
 * The saved digest is compared against the bytes on disk, so a report edited
 * after the campaign validated it is refused here rather than handed upward as
 * evidence. Every refusal is a block: a wave that cannot be re-proven is never
 * silently treated as clean.
 */

/** What a finished audit proved, or why it cannot be read as evidence. */
export type AuditAutopilotEvidence =
  | { kind: "waiting" }
  | {
      kind: "blocked";
      reason: string;
      /**
       * Set only for the one block that a bounded re-dispatch can repair: the
       * campaign is stopped at a wave that validated nothing AND has no report
       * on disk. Everything else (a cancelled campaign, an edited artifact, a
       * report that exists but fails its gate) is a real stop and must never be
       * retried automatically -- re-running a wave whose output was rejected
       * would hide the rejection instead of resolving it.
       */
      recoverable?: {
        waveId: "core" | "second" | "performance";
        /** The dispatch whose output never landed; the budget is counted from here. */
        attempt: number;
      };
      /**
       * T-686 §10 (SAIHANDOFF §10): a report that LANDED and was refused is a
       * formatting defect, not an audit verdict. While the wave's own attempt
       * counter is still under the limit, the audit service's retry preserves
       * the refused bytes and re-dispatches the SAME wave with the validator's
       * refusal in its prompt -- a bounded correction inside the SAME
       * iteration, instead of closing the iteration and orphaning the
       * corrected campaign under a duplicate re-audit.
       */
      correctable?: {
        waveId: "core" | "second" | "performance";
        /** The refused dispatch's attempt; the corrective re-dispatch is +1. */
        attempt: number;
        /** The validator's refusal detail that will be fed back into the prompt. */
        reason: string;
      };
    }
  | {
      kind: "audited";
      waveArtifacts: Record<string, string>;
      combinedSha256: string;
      findings: ZaicodeAuditAutopilotFoundFinding[];
      /** Structured verified findings parsed by the canonical Quick3 validator (never a second parser). */
      verifiedFindings: ZaicodeDirectorHandoffFinding[];
      /** Verified wave markdown bytes keyed by waveId. */
      waveReports: Record<string, string>;
      /** Verified combined A3 markdown bytes when readable through the audit port. */
      combinedMarkdown: string | null;
      /** Exact on-disk combined artifact path when exposed by the audit port. */
      combinedArtifactPath: string | null;
      /** Exact on-disk wave artifact paths keyed by waveId when exposed by the audit port. */
      waveArtifactPaths: Record<string, string>;
      /** Frozen audited source identity from the audit campaign. */
      auditedSourceIdentity: string;
    };

export interface AuditAutopilotEvidenceDeps {
  readReport(campaignId: string, waveId: string): Promise<string | null>;
  readCombined?(campaignId: string): Promise<string | null>;
  getArtifactPaths?(campaignId: string): Promise<{
    dir: string;
    combinedPath: string | null;
    wavePaths: Record<string, string>;
  } | null>;
}

export async function readAuditAutopilotEvidence(
  audit: ZaicodeAuditCampaign,
  deps: AuditAutopilotEvidenceDeps,
): Promise<AuditAutopilotEvidence> {
  if (audit.status === "cancelled") {
    return { kind: "blocked", reason: "the audit campaign was cancelled" };
  }
  if (audit.status === "blocked") {
    const rejected = audit.waves.find((wave) => wave.rejectReason)?.rejectReason;
    // Only a wave that produced NO file is repairable by re-dispatching it: the
    // inspector did the work and the finalization step never landed. A wave
    // whose report exists but was rejected must not be retried -- a second run
    // would either reproduce the same rejection or, worse, pass with different
    // text and bury the reason the gate refused the first one.
    //
    // `rejectReason` cannot decide this: the service stores the validator's
    // human detail there, not its reason code. The artifact is the only honest
    // source, so the file is read here rather than inferred from a string.
    const stuck = audit.waves[audit.currentWaveIndex];
    const known = stuck
      ? ZAICODE_AUDIT_QUICK3_PROFILE.waves.find((wave) => wave.id === stuck.waveId)
      : undefined;
    const landed = stuck ? await deps.readReport(audit.campaignId, stuck.waveId) : null;
    const nothingLanded = landed === null || landed.trim().length === 0;
    return {
      kind: "blocked",
      reason: rejected ?? "the audit campaign is blocked",
      ...(stuck && known && !stuck.resultSha256 && nothingLanded
        ? { recoverable: { waveId: known.id, attempt: stuck.attempt ?? 0 } }
        : {}),
      ...(stuck &&
      known &&
      !stuck.resultSha256 &&
      !nothingLanded &&
      (stuck.attempt ?? 0) < ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT
        ? {
            correctable: {
              waveId: known.id,
              attempt: stuck.attempt ?? 0,
              reason: rejected ?? "the report was refused",
            },
          }
        : {}),
    };
  }
  if (audit.status !== "complete") return { kind: "waiting" };

  const waveArtifacts: Record<string, string> = {};
  const waveReports: Record<string, string> = {};
  const findings: ZaicodeAuditAutopilotFoundFinding[] = [];
  const verifiedFindings: ZaicodeDirectorHandoffFinding[] = [];
  let predecessor: string | undefined;

  for (const wave of ZAICODE_AUDIT_QUICK3_PROFILE.waves) {
    const saved = audit.waves.find((entry) => entry.waveId === wave.id);
    if (!saved?.resultSha256) {
      return { kind: "blocked", reason: `the ${wave.id} wave saved no artifact digest` };
    }
    const text = await deps.readReport(audit.campaignId, wave.id);
    if (text === null) return { kind: "blocked", reason: `the ${wave.id} artifact is missing from disk` };
    // The digest is the campaign's own record of what it validated. Checking it
    // against the bytes read now means a report edited after the fact is
    // refused here instead of being handed to the parent as evidence.
    if (sha256Hex(text) !== saved.resultSha256) {
      return { kind: "blocked", reason: `the ${wave.id} artifact changed after the campaign validated it` };
    }
    const verdict = validateZaicodeAuditArtifact(text, {
      projectName: audit.projectName,
      runId: audit.runId ?? "",
      waveId: wave.id,
      ...(predecessor ? { predecessorSha256: predecessor } : {}),
      artifactSha256: saved.resultSha256,
      artifactExists: true,
    });
    if (!verdict.valid) {
      return { kind: "blocked", reason: `the ${wave.id} artifact no longer passes its gate: ${verdict.detail}` };
    }
    waveArtifacts[wave.id] = saved.resultSha256;
    waveReports[wave.id] = text;
    predecessor = saved.resultSha256;
    for (const ticket of verdict.tickets) findings.push({ waveId: wave.id, ticket });
    for (const parsed of verdict.parsedFindings ?? []) {
      const missingParts: string[] = [];
      if (parsed.affectedFiles.length === 0) missingParts.push("affected file paths");
      if (parsed.reproduction.length === 0) missingParts.push("explicit reproduction steps");
      verifiedFindings.push({
        id: `${wave.id}:${parsed.ticketKey}`,
        waveId: wave.id,
        ticket: parsed.ticket,
        severity: parsed.severity,
        title: parsed.title,
        evidence: parsed.evidence.length > 0 ? parsed.evidence : [`wave ${wave.id}: ${parsed.ticket}`],
        affectedFiles: parsed.affectedFiles,
        reproduction: parsed.reproduction,
        requiredFixes: parsed.requiredFixes.length > 0 ? parsed.requiredFixes : [`Verify and resolve ${parsed.ticket}`],
        acceptanceTests: parsed.acceptanceTests,
        classification: parsed.classification,
        investigationRequired:
          missingParts.length > 0
            ? `Audit report omitted ${missingParts.join(" and ")}; inspect source and confirm reproduction before patching.`
            : null,
      });
    }
  }

  const combinedSha256 = audit.combined?.sha256;
  if (!combinedSha256) {
    return { kind: "blocked", reason: "the campaign is complete without a combined handoff" };
  }
  let combinedMarkdown: string | null = null;
  if (deps.readCombined) {
    const rawCombined = await deps.readCombined(audit.campaignId);
    if (rawCombined !== null) {
      if (sha256Hex(rawCombined) !== combinedSha256) {
        return { kind: "blocked", reason: "the combined handoff artifact changed after the campaign validated it" };
      }
      combinedMarkdown = rawCombined;
    }
  }
  const artifactPaths = deps.getArtifactPaths
    ? await deps.getArtifactPaths(audit.campaignId).catch(() => null)
    : null;
  return {
    kind: "audited",
    waveArtifacts,
    combinedSha256,
    findings,
    verifiedFindings,
    waveReports,
    combinedMarkdown,
    combinedArtifactPath: artifactPaths?.combinedPath ?? null,
    waveArtifactPaths: artifactPaths?.wavePaths ?? {},
    auditedSourceIdentity: audit.sourceIdentity ?? "unknown",
  };
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
