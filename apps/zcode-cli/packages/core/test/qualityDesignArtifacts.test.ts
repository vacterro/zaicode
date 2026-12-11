import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assessDesignArtifact,
  mintDesignAssessmentReceipts,
} from "../src/runtime/methods/quality-evidence-artifacts.js";
import { validateReceiptAgainstConstraints } from "../src/runtime/methods/quality-evidence-validation.js";
import type { SessionGoal } from "../src/runtime/deps.js";

/**
 * T-661 / SAIHANDOFF MODE 2 §5: a digest proves which bytes were observed, not
 * that the bytes satisfy an engineering obligation. D01-D05 from §19.
 */

const OBJECTIVE = "repair the workspace source identity scope regression";
const FINGERPRINT = "content:" + "a".repeat(64);

const POLICY = {
  level: "QUALITY_MAX" as const,
  budgetHours: 72,
  source: "default" as const,
  policyVersion: 1,
};

function goal(): SessionGoal {
  return {
    sessionID: "sess_design",
    targetID: "goal_design",
    objective: OBJECTIVE,
    summaryTitle: null,
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    time: { created: 1, updated: 2 },
  } as SessionGoal;
}

const ROOT_CAUSE_DOC = `# Root cause research: workspace source identity scope

## Observed failure

Changing main.py at the repository root left the reported source identity
unchanged, while changing src/a.js did change it. The regression only appeared
once the identity walk was limited to a fixed list of source roots.

## Reproduction

Two disposable Git repositories were created. The first contained main.py and
src/a.js, both committed. The second differed only in the bytes of main.py. The
production identity implementation reported identical identities for both.

## Mechanism

collectWorkspaceSourceIdentity calls existingSourceRoots(repositoryRoot) and
falls back to the first present entry. When src exists, the root level Python
file is never enumerated, so its bytes never reach the digest. The identity is
still reported as authoritative because no limitation is recorded.

## Why it matters

Stale verification evidence then authorises a changed workspace, which is the
original defect this fingerprint was introduced to prevent.
`;

const ALTERNATIVE_DOC = `# Alternative evaluation: source identity scope

## Candidates

Three options were compared for the identity scope.

1. Keep the fixed source-root list and document the limitation. Rejected: the
   list is derived from the desktop build layout, not from a project contract.
2. Enumerate everything Git knows and keep .gitignore as the only exclusion
   authority. Chosen: it is the project's own declaration of generated output.
3. Ask the model for an explicit scope per task. Rejected as an option because a
   self-declared scope can silently shrink coverage and recreate the defect.

## Trade-off

The chosen alternative hashes more bytes than the previous candidate list, which
costs time on large trees but is the only option that cannot omit a project
layout. The tradeoff is bounded by the existing file-count cap, which marks the
result non-authoritative instead of silently truncating.
`;

const PADDING = "x".repeat(200);

const ROOT_CAUSE_ASSESSMENT =
  "The document names the observed failure, reproduces it in two disposable repositories and explains the mechanism in collectWorkspaceSourceIdentity, so the root cause is established rather than asserted.";

function claim(input: {
  id: "root_cause_research" | "alternative_evaluation" | "refinement";
  artifactPath: string;
  evidence: string;
  artifactDigest?: string;
}) {
  return {
    id: input.id,
    status: "SATISFIED" as const,
    evidence: input.evidence,
    artifactPath: input.artifactPath,
    ...(input.artifactDigest ? { artifactDigest: input.artifactDigest } : {}),
  };
}

function mint(
  root: string,
  claims: ReturnType<typeof claim>[],
): ReturnType<typeof mintDesignAssessmentReceipts> {
  return mintDesignAssessmentReceipts({
    target: goal(),
    policy: POLICY,
    claims,
    workspaceRoot: root,
    currentSourceFingerprint: FINGERPRINT,
  });
}

test("D01: 200 repeated characters cannot satisfy research", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-design-padding-"));
  try {
    const path = join(root, "padding.txt");
    writeFileSync(path, PADDING, "utf8");
    const assessment = assessDesignArtifact({
      artifactPath: path,
      obligationId: "root_cause_research",
      objective: OBJECTIVE,
      assessmentText: ROOT_CAUSE_ASSESSMENT,
    });
    assert.equal(assessment.ok, false);
    assert.equal(mint(root, [
      claim({ id: "root_cause_research", artifactPath: path, evidence: ROOT_CAUSE_ASSESSMENT }),
    ]).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("D02: an unrelated artifact cannot satisfy alternative evaluation", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-design-unrelated-"));
  try {
    const path = join(root, "unrelated.md");
    writeFileSync(
      path,
      "# Release checklist\n\nThis document records the packaging steps, the artifact gate and the privacy scan that must run before an unpacked build is published to the installer.\n",
      "utf8",
    );
    const receipts = mint(root, [
      claim({
        id: "alternative_evaluation",
        artifactPath: path,
        evidence:
          "Compared the candidate documents and rejected the one that does not reason about alternatives or trade-offs.",
      }),
    ]);
    assert.equal(receipts.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("D03: a matching digest alone cannot certify engineering substance", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-design-digest-"));
  try {
    const path = join(root, "padding.txt");
    writeFileSync(path, PADDING, "utf8");
    const digest = createHash("sha256").update(PADDING).digest("hex");
    const receipts = mint(root, [
      claim({
        id: "root_cause_research",
        artifactPath: path,
        artifactDigest: digest,
        evidence: ROOT_CAUSE_ASSESSMENT,
      }),
    ]);
    assert.equal(receipts.length, 0, "the digest matches and the artifact is still padding");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("D04: a genuinely assessed artifact is accepted", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-design-substantive-"));
  try {
    const path = join(root, "root-cause.md");
    writeFileSync(path, ROOT_CAUSE_DOC, "utf8");
    const receipts = mint(root, [
      claim({ id: "root_cause_research", artifactPath: path, evidence: ROOT_CAUSE_ASSESSMENT }),
    ]);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.obligationId, "root_cause_research");
    assert.equal(receipts[0]?.evidenceKind, "design_assessment");
    assert.equal(receipts[0]?.result, "PASS");
    assert.equal(receipts[0]?.sourceFingerprint, FINGERPRINT);
    assert.match(receipts[0]?.summary ?? "", /root_cause_research assessed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one document supports several obligations only when each is assessed", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-design-multi-"));
  try {
    const research = join(root, "root-cause.md");
    writeFileSync(research, ROOT_CAUSE_DOC, "utf8");
    const alternative = join(root, "alternatives.md");
    writeFileSync(alternative, ALTERNATIVE_DOC, "utf8");

    const receipts = mint(root, [
      claim({ id: "root_cause_research", artifactPath: research, evidence: ROOT_CAUSE_ASSESSMENT }),
      claim({
        id: "alternative_evaluation",
        artifactPath: research,
        evidence:
          "Compared three candidate options for the identity scope and rejected two of them with a stated trade-off, so the alternative evaluation is reasoned.",
      }),
      claim({
        id: "alternative_evaluation",
        artifactPath: alternative,
        artifactDigest: createHash("sha256").update(ALTERNATIVE_DOC).digest("hex"),
        evidence:
          "Three candidate options were compared, two rejected and the chosen alternative names its trade-off against the others.",
      }),
    ]);
    const byObligation = receipts.map((receipt) => receipt.obligationId).sort();
    assert.deepEqual(byObligation, ["alternative_evaluation", "root_cause_research"]);
    for (const receipt of receipts) {
      assert.equal(receipt.evidenceKind, "design_assessment");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bare artifact_file receipt cannot satisfy a design obligation", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-design-kind-"));
  try {
    const path = join(root, "root-cause.md");
    writeFileSync(path, ROOT_CAUSE_DOC, "utf8");
    const digest = createHash("sha256").update(ROOT_CAUSE_DOC).digest("hex");
    const rejection = validateReceiptAgainstConstraints({
      obligation: "root_cause_research",
      receipt: {
        goalId: "goal_design",
        policyVersion: 1,
        obligationId: "root_cause_research",
        evidenceKind: "artifact_file",
        evidenceId: "artifact:integrity-only",
        executionId: "artifact:integrity-only",
        producerId: "host:artifact-verifier",
        artifactPath: path,
        artifactDigest: digest,
        sourceFingerprint: FINGERPRINT,
        result: "PASS",
        recordedAt: new Date().toISOString(),
      },
      target: goal(),
      executorId: "sess_design",
      policyVersion: 1,
      currentSourceFingerprint: FINGERPRINT,
      workspaceRoot: root,
    });
    assert.equal(rejection?.code, "WRONG_EVIDENCE_KIND");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
