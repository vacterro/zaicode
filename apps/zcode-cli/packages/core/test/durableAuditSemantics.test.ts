import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  classifyDurableAuditCampaign,
  discoverDurableDirectorChallengeReceipts,
} from "../src/runtime/methods/independent-challenger.js";

/**
 * T-659 / SAIHANDOFF MODE 2 §7: a completed A3/Quick3 campaign is not an
 * approval. The real campaign contract says `complete` means the waves and the
 * combined artifact were saved; `findings` is the verified finding count. A
 * campaign with unresolved findings, a different goal, stale source or a
 * tampered combined artifact must never become positive independent evidence.
 */

const SOURCE = "content:" + "a".repeat(64);
const GOAL = "goal_audit_semantics";

function writeCampaign(input: {
  auditsRoot: string;
  campaignId: string;
  workspacePath: string;
  status?: string;
  findings?: number;
  actionableFindings?: number | null;
  sourceIdentity?: string | null;
  goalId?: string | null;
  combinedText?: string;
  combinedShaOverride?: string;
}): string {
  const dir = join(input.auditsRoot, input.campaignId);
  mkdirSync(dir, { recursive: true });
  const combinedText = input.combinedText ?? "# Combined audit\n\nreviewed\n";
  const combinedSha =
    input.combinedShaOverride ??
    createHash("sha256").update(combinedText).digest("hex");
  writeFileSync(join(dir, "combined.md"), combinedText, "utf8");
  writeFileSync(
    join(dir, "campaign.json"),
    JSON.stringify({
      schemaVersion: 2,
      campaignId: input.campaignId,
      runId: `run-${input.campaignId}`,
      workspacePath: input.workspacePath,
      projectName: "product",
      status: input.status ?? "complete",
      findings: input.findings ?? 0,
      ...(input.actionableFindings !== undefined
        ? { actionableFindings: input.actionableFindings }
        : {}),
      ...(input.sourceIdentity === null
        ? {}
        : { sourceIdentity: input.sourceIdentity ?? SOURCE }),
      ...(input.goalId === null
        ? {}
        : {
            goalBinding: {
              goalId: input.goalId ?? GOAL,
              objective: "implement the feature",
              objectiveSha256: createHash("sha256")
                .update("implement the feature")
                .digest("hex"),
            },
          }),
      combined: { file: "combined.md", sha256: combinedSha, synthesizedAt: "2026-11-26T22:00:00.000Z" },
      updatedAt: "2026-11-26T22:00:00.000Z",
    }),
    "utf8",
  );
  return dir;
}

function workspace(): { root: string; auditsRoot: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-audit-semantics-"));
  const auditsRoot = join(root, "zaicode-audits");
  mkdirSync(auditsRoot, { recursive: true });
  return { root, auditsRoot };
}

/** Write a campaign whose individual fields can be malformed on purpose. */
function writeRawCampaign(
  auditsRoot: string,
  campaignId: string,
  overrides: Record<string, unknown>,
): string {
  const dir = join(auditsRoot, campaignId);
  mkdirSync(dir, { recursive: true });
  const combinedText = "# Combined audit\n\nreviewed\n";
  const base: Record<string, unknown> = {
    schemaVersion: 2,
    campaignId,
    runId: `run-${campaignId}`,
    workspacePath: marshalWorkspace,
    projectName: "product",
    status: "complete",
    findings: 0,
    actionableFindings: null,
    sourceIdentity: SOURCE,
    goalBinding: {
      goalId: GOAL,
      objective: "implement the feature",
      objectiveSha256: createHash("sha256").update("implement the feature").digest("hex"),
    },
    combined: {
      file: "combined.md",
      sha256: createHash("sha256").update(combinedText).digest("hex"),
      synthesizedAt: "2026-11-26T22:00:00.000Z",
    },
    updatedAt: "2026-11-26T22:00:00.000Z",
  };
  writeFileSync(join(dir, "combined.md"), combinedText, "utf8");
  writeFileSync(
    join(dir, "campaign.json"),
    JSON.stringify({ ...base, ...overrides }),
    "utf8",
  );
  return dir;
}

let marshalWorkspace = "";

function dispositionOf(dir: string): string {
  return classifyDurableAuditCampaign({
    campaign: JSON.parse(readFileSync(join(dir, "campaign.json"), "utf8")),
    campaignDir: dir,
    workspaceRoot: marshalWorkspace,
    goalId: GOAL,
    objective: "implement the feature",
    sourceFingerprint: SOURCE,
  }).disposition;
}

test("A01/A02: unknown or malformed finding counts never become clean", () => {
  const { root, auditsRoot } = workspace();
  marshalWorkspace = root;
  try {
    const missing = writeRawCampaign(auditsRoot, "a-missing", { findings: undefined });
    assert.equal(dispositionOf(missing), "AUDIT_OUTCOME_UNKNOWN");

    const negative = writeRawCampaign(auditsRoot, "a-negative", { findings: -2 });
    assert.equal(dispositionOf(negative), "AUDIT_OUTCOME_UNKNOWN");

    const text = writeRawCampaign(auditsRoot, "a-text", { findings: "0" });
    assert.equal(dispositionOf(text), "AUDIT_OUTCOME_UNKNOWN");

    const fractional = writeRawCampaign(auditsRoot, "a-fraction", { findings: 1.5 });
    assert.equal(dispositionOf(fractional), "AUDIT_OUTCOME_UNKNOWN");

    const badActionable = writeRawCampaign(auditsRoot, "a-actionable", {
      findings: 0,
      actionableFindings: "none",
    });
    assert.equal(dispositionOf(badActionable), "AUDIT_OUTCOME_UNKNOWN");

    const noIdentity = writeRawCampaign(auditsRoot, "a-no-id", { campaignId: undefined });
    assert.equal(dispositionOf(noIdentity), "AUDIT_OUTCOME_UNKNOWN");

    const clean = writeRawCampaign(auditsRoot, "a-clean", { findings: 0, actionableFindings: 0 });
    assert.equal(dispositionOf(clean), "AUDIT_COMPLETE_CLEAN");

    const receipts = discoverDurableDirectorChallengeReceipts({
      workspaceRoot: root,
      goalId: GOAL,
      sourceFingerprint: SOURCE,
      policyVersion: 1,
      auditsRoot,
    });
    assert.equal(
      receipts.filter((receipt) => receipt.result === "APPROVED").length,
      1,
      "only the explicitly zero-findings campaign approves",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a complete clean goal-bound audit is positive evidence", () => {
  const { root, auditsRoot } = workspace();
  try {
    const dir = writeCampaign({ auditsRoot, campaignId: "c-clean", workspacePath: root });
    const classification = classifyDurableAuditCampaign({
      campaign: JSON.parse(readFileSync(join(dir, "campaign.json"), "utf8")),
      campaignDir: dir,
      workspaceRoot: root,
      goalId: GOAL,
      objective: "implement the feature",
      sourceFingerprint: SOURCE,
    });
    assert.equal(classification.disposition, "AUDIT_COMPLETE_CLEAN");

    const receipts = discoverDurableDirectorChallengeReceipts({
      workspaceRoot: root,
      goalId: GOAL,
      objective: "implement the feature",
      sourceFingerprint: SOURCE,
      policyVersion: 1,
      auditsRoot,
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.result, "APPROVED");
    assert.equal(receipts[0]?.policyVersion, 1);
    assert.equal(receipts[0]?.goalId, GOAL);
    assert.equal(receipts[0]?.evidenceKind, "independent_review");
    assert.ok(receipts[0]?.artifactDigest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a completed audit with confirmed findings is negative evidence", () => {
  const { root, auditsRoot } = workspace();
  try {
    const dir = writeCampaign({
      auditsRoot,
      campaignId: "c-findings",
      workspacePath: root,
      findings: 3,
    });
    const classification = classifyDurableAuditCampaign({
      campaign: JSON.parse(readFileSync(join(dir, "campaign.json"), "utf8")),
      campaignDir: dir,
      workspaceRoot: root,
      goalId: GOAL,
      sourceFingerprint: SOURCE,
    });
    assert.equal(classification.disposition, "AUDIT_COMPLETE_WITH_FINDINGS");
    const receipts = discoverDurableDirectorChallengeReceipts({
      workspaceRoot: root,
      goalId: GOAL,
      sourceFingerprint: SOURCE,
      auditsRoot,
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.result, "REJECTED");
    assert.match(receipts[0]?.summary ?? "", /AUDIT_COMPLETE_WITH_FINDINGS/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unrelated goals, missing bindings, stale source and tampered artifacts are refused", () => {
  const { root, auditsRoot } = workspace();
  try {
    const noBinding = join(auditsRoot, "c-no-binding");
    mkdirSync(noBinding, { recursive: true });
    writeCampaign({
      auditsRoot,
      campaignId: "c-no-binding",
      workspacePath: root,
      goalId: null,
    });
    const noBindingClassification = classifyDurableAuditCampaign({
      campaign: JSON.parse(readFileSync(join(noBinding, "campaign.json"), "utf8")),
      campaignDir: noBinding,
      workspaceRoot: root,
      goalId: GOAL,
      sourceFingerprint: SOURCE,
    });
    assert.equal(noBindingClassification.disposition, "AUDIT_UNRELATED");
    assert.equal(
      discoverDurableDirectorChallengeReceipts({
        workspaceRoot: root,
        goalId: GOAL,
        sourceFingerprint: SOURCE,
        auditsRoot,
      }).length,
      0,
      "no goal binding cannot authorize the current goal",
    );
    rmSync(noBinding, { recursive: true, force: true });

    const otherGoal = writeCampaign({
      auditsRoot,
      campaignId: "c-other-goal",
      workspacePath: root,
      goalId: "goal_somebody_else",
    });
    assert.equal(
      classifyDurableAuditCampaign({
        campaign: JSON.parse(readFileSync(join(otherGoal, "campaign.json"), "utf8")),
        campaignDir: otherGoal,
        workspaceRoot: root,
        goalId: GOAL,
        sourceFingerprint: SOURCE,
      }).disposition,
      "AUDIT_UNRELATED",
    );
    rmSync(otherGoal, { recursive: true, force: true });

    const stale = writeCampaign({
      auditsRoot,
      campaignId: "c-stale",
      workspacePath: root,
      sourceIdentity: "content:" + "b".repeat(64),
    });
    assert.equal(
      classifyDurableAuditCampaign({
        campaign: JSON.parse(readFileSync(join(stale, "campaign.json"), "utf8")),
        campaignDir: stale,
        workspaceRoot: root,
        goalId: GOAL,
        sourceFingerprint: SOURCE,
      }).disposition,
      "AUDIT_STALE",
    );
    rmSync(stale, { recursive: true, force: true });

    const tampered = writeCampaign({
      auditsRoot,
      campaignId: "c-tampered",
      workspacePath: root,
      combinedText: "# changed after the verdict\n",
      combinedShaOverride: "c".repeat(64),
    });
    assert.equal(
      classifyDurableAuditCampaign({
        campaign: JSON.parse(readFileSync(join(tampered, "campaign.json"), "utf8")),
        campaignDir: tampered,
        workspaceRoot: root,
        goalId: GOAL,
        sourceFingerprint: SOURCE,
      }).disposition,
      "AUDIT_STALE",
    );
    rmSync(tampered, { recursive: true, force: true });

    const unknown = writeCampaign({
      auditsRoot,
      campaignId: "c-no-source",
      workspacePath: root,
      sourceIdentity: null,
    });
    assert.equal(
      classifyDurableAuditCampaign({
        campaign: JSON.parse(readFileSync(join(unknown, "campaign.json"), "utf8")),
        campaignDir: unknown,
        workspaceRoot: root,
        goalId: GOAL,
        sourceFingerprint: SOURCE,
      }).disposition,
      "AUDIT_OUTCOME_UNKNOWN",
    );
    rmSync(unknown, { recursive: true, force: true });

    const running = writeCampaign({
      auditsRoot,
      campaignId: "c-running",
      workspacePath: root,
      status: "running",
    });
    assert.equal(
      classifyDurableAuditCampaign({
        campaign: JSON.parse(readFileSync(join(running, "campaign.json"), "utf8")),
        campaignDir: running,
        workspaceRoot: root,
        goalId: GOAL,
        sourceFingerprint: SOURCE,
      }).disposition,
      "AUDIT_INCOMPLETE",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
