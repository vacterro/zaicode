import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ZaicodeQualityEvidenceReceipt } from "@zcode/shared";

/**
 * Durable Director/AuditLoop campaign evidence (T-659 / SAIHANDOFF MODE 2 §7).
 *
 * A completed A3/Quick3 campaign is not an approval. The real campaign contract
 * (packages/shared/src/zaicode-audits.ts) says `complete` means every wave and
 * the combined handoff are saved; `findings` is the verified finding count.
 * Only a complete, source-matched, goal-bound campaign with no confirmed
 * findings may become positive independent evidence.
 */

export interface DurableAuditCampaign {
  campaignId?: string;
  runId?: string;
  workspacePath?: string;
  status?: string;
  sourceIdentity?: string;
  updatedAt?: string;
  findings?: number;
  actionableFindings?: number | null;
  goalBinding?: { goalId?: string; objective?: string; objectiveSha256?: string } | null;
  combined?: { file?: string; sha256?: string; synthesizedAt?: string } | null;
}

export type DurableAuditDisposition =
  | "AUDIT_COMPLETE_CLEAN"
  | "AUDIT_COMPLETE_WITH_FINDINGS"
  | "AUDIT_INCOMPLETE"
  | "AUDIT_STALE"
  | "AUDIT_UNRELATED"
  | "AUDIT_OUTCOME_UNKNOWN";

export interface DurableAuditClassification {
  disposition: DurableAuditDisposition;
  campaignId?: string;
  runId?: string;
  detail: string;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * A verified finding count, or null when the campaign does not actually report
 * one. MODE 2 §8: `Number.isFinite(x) ? x : 0` turned an unknown outcome into a
 * clean audit, which is the one conversion an approval gate may never make.
 */
function readFindingCount(value: unknown): number | null {
  if (typeof value !== "number") return null;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function parseCampaign(path: string): DurableAuditCampaign | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as DurableAuditCampaign;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Classify one durable audit campaign against the requested goal.
 *
 * `AUDIT_COMPLETE_WITH_FINDINGS` is deliberately distinct from
 * `AUDIT_COMPLETE_CLEAN`: audit execution completeness is not a quality
 * verdict. Missing source identity is `AUDIT_OUTCOME_UNKNOWN`, never a pass.
 */
export function classifyDurableAuditCampaign(input: {
  campaign: DurableAuditCampaign;
  campaignDir: string;
  workspaceRoot: string;
  goalId: string;
  objective?: string;
  sourceFingerprint?: string;
}): DurableAuditClassification {
  const { campaign, campaignDir, goalId } = input;
  const rawCampaignId =
    typeof campaign.campaignId === "string" ? campaign.campaignId.trim() : "";
  const campaignId = rawCampaignId || "unknown";
  if (!rawCampaignId) {
    return {
      disposition: "AUDIT_OUTCOME_UNKNOWN",
      campaignId,
      detail: "the campaign carries no campaign identity, so it is not a durable record",
    };
  }
  if (!input.sourceFingerprint) {
    return {
      disposition: "AUDIT_OUTCOME_UNKNOWN",
      campaignId,
      detail: "the current source identity could not be proven, so no audit can be bound to it",
    };
  }
  if (campaign.status !== "complete") {
    return {
      disposition: "AUDIT_INCOMPLETE",
      campaignId,
      runId: campaign.runId,
      detail: `campaign status is ${String(campaign.status ?? "unknown")}, not complete`,
    };
  }
  if (!campaign.runId) {
    return {
      disposition: "AUDIT_OUTCOME_UNKNOWN",
      campaignId,
      detail: "the campaign has no run identity",
    };
  }
  const binding = campaign.goalBinding;
  if (!binding?.goalId) {
    return {
      disposition: "AUDIT_UNRELATED",
      campaignId,
      runId: campaign.runId,
      detail: "the campaign carries no goal binding",
    };
  }
  if (binding.goalId !== goalId) {
    return {
      disposition: "AUDIT_UNRELATED",
      campaignId,
      runId: campaign.runId,
      detail: `the campaign is bound to ${binding.goalId}, not ${goalId}`,
    };
  }
  if (
    binding.objectiveSha256 &&
    input.objective &&
    createHash("sha256").update(input.objective).digest("hex") !== binding.objectiveSha256
  ) {
    return {
      disposition: "AUDIT_UNRELATED",
      campaignId,
      runId: campaign.runId,
      detail: "the campaign's bound objective does not match the active goal objective",
    };
  }
  if (!campaign.sourceIdentity) {
    return {
      disposition: "AUDIT_OUTCOME_UNKNOWN",
      campaignId,
      runId: campaign.runId,
      detail: "the campaign recorded no reviewed source identity",
    };
  }
  if (campaign.sourceIdentity !== input.sourceFingerprint) {
    return {
      disposition: "AUDIT_STALE",
      campaignId,
      runId: campaign.runId,
      detail: `the campaign reviewed ${campaign.sourceIdentity}, current source is ${input.sourceFingerprint}`,
    };
  }
  const combined = campaign.combined;
  if (!combined?.file || !combined.sha256) {
    return {
      disposition: "AUDIT_INCOMPLETE",
      campaignId,
      runId: campaign.runId,
      detail: "the campaign is complete without a combined artifact digest",
    };
  }
  const artifactPath = resolve(campaignDir, combined.file);
  if (!existsSync(artifactPath)) {
    return {
      disposition: "AUDIT_STALE",
      campaignId,
      runId: campaign.runId,
      detail: `the combined artifact is missing: ${combined.file}`,
    };
  }
  if (sha256File(artifactPath).toLowerCase() !== combined.sha256.toLowerCase()) {
    return {
      disposition: "AUDIT_STALE",
      campaignId,
      runId: campaign.runId,
      detail: "the combined artifact no longer matches the digest the campaign recorded",
    };
  }
  // MODE 2 §8: confirmed zero, confirmed positive, malformed, missing and
  // unknown are five different facts. Only the first two may decide a verdict.
  const findings = readFindingCount(campaign.findings);
  if (findings === null) {
    return {
      disposition: "AUDIT_OUTCOME_UNKNOWN",
      campaignId,
      runId: campaign.runId,
      detail: `the campaign reports no valid verified finding count (${String(campaign.findings)})`,
    };
  }
  const actionableRaw = campaign.actionableFindings;
  const actionable =
    actionableRaw === undefined || actionableRaw === null ? 0 : readFindingCount(actionableRaw);
  if (actionable === null) {
    return {
      disposition: "AUDIT_OUTCOME_UNKNOWN",
      campaignId,
      runId: campaign.runId,
      detail: `the campaign reports a malformed actionable finding count (${String(actionableRaw)})`,
    };
  }
  const total = Math.max(findings, actionable);
  if (total > 0) {
    return {
      disposition: "AUDIT_COMPLETE_WITH_FINDINGS",
      campaignId,
      runId: campaign.runId,
      detail: `the completed audit carries ${total} verified finding(s)`,
    };
  }
  return {
    disposition: "AUDIT_COMPLETE_CLEAN",
    campaignId,
    runId: campaign.runId,
    detail: "a complete, source-matched, goal-bound audit with no confirmed findings",
  };
}

/**
 * Reuse durable audit artifacts only when they are a real independent verdict
 * for THIS goal and THIS source generation. The campaign's own goalId is never
 * assigned from the caller: a workspace match alone does not turn someone
 * else's historical campaign into evidence.
 */
export function discoverDurableDirectorChallengeReceipts(input: {
  workspaceRoot?: string;
  goalId: string;
  objective?: string;
  sourceFingerprint?: string;
  policyVersion?: number;
  auditsRoot?: string;
}): ZaicodeQualityEvidenceReceipt[] {
  const root = input.workspaceRoot?.trim();
  if (!root || !input.sourceFingerprint) return [];
  const normalizedRoot = resolve(root).toLowerCase();
  const auditsDir = input.auditsRoot ?? join(homedir(), ".zaicode", "v2", "zaicode-audits");
  if (!existsSync(auditsDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(auditsDir);
  } catch {
    return [];
  }
  const ordered = entries
    .map((name) => {
      try {
        return { name, mtime: statSync(join(auditsDir, name)).mtimeMs };
      } catch {
        return { name, mtime: 0 };
      }
    })
    .sort((left, right) => right.mtime - left.mtime)
    .slice(0, 100);
  const receipts: ZaicodeQualityEvidenceReceipt[] = [];
  for (const entry of ordered) {
    const campaignDir = join(auditsDir, entry.name);
    const campaign = parseCampaign(join(campaignDir, "campaign.json"));
    if (!campaign?.workspacePath) continue;
    if (resolve(campaign.workspacePath).toLowerCase() !== normalizedRoot) continue;
    const classification = classifyDurableAuditCampaign({
      campaign,
      campaignDir,
      workspaceRoot: root,
      goalId: input.goalId,
      ...(input.objective ? { objective: input.objective } : {}),
      sourceFingerprint: input.sourceFingerprint,
    });
    if (
      classification.disposition !== "AUDIT_COMPLETE_CLEAN" &&
      classification.disposition !== "AUDIT_COMPLETE_WITH_FINDINGS"
    ) {
      continue;
    }
    const campaignId = campaign.campaignId ?? entry.name;
    const artifactPath = campaign.combined?.file
      ? resolve(campaignDir, campaign.combined.file)
      : undefined;
    receipts.push({
      goalId: input.goalId,
      obligationId: "independent_challenge",
      evidenceKind: "independent_review",
      evidenceId: `director-audit:${campaignId}:${campaign.runId}`,
      executionId: `director-audit-run:${campaign.runId}`,
      producerId: `director-audit:${campaignId}`,
      reviewerRole: "director_audit",
      policyVersion: input.policyVersion ?? 1,
      sourceFingerprint: campaign.sourceIdentity,
      ...(artifactPath ? { artifactPath } : {}),
      ...(campaign.combined?.sha256 ? { artifactDigest: campaign.combined.sha256 } : {}),
      result: classification.disposition === "AUDIT_COMPLETE_CLEAN" ? "APPROVED" : "REJECTED",
      recordedAt:
        campaign.combined?.synthesizedAt ?? campaign.updatedAt ?? new Date().toISOString(),
      summary: `${classification.disposition}: ${classification.detail}`,
    });
  }
  return receipts;
}
