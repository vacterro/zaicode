import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ZaicodeQualityEvidenceReceipt } from "@zcode/shared";
import { createHostQualityEvidenceResolver } from "../src/zcode-protocol/quality-evidence-bridge.js";

/**
 * T-659 / SAIHANDOFF MODE 2 §6: the resolver that always existed now has a
 * producer. This proves the consumer side: a stored `v4/quality_evidence`
 * record reaches the Host resolver unchanged, malformed records are skipped,
 * and an unreadable store adds nothing instead of fabricating a receipt.
 */

const GOAL = "goal_bridge";
const SOURCE = "content:" + "a".repeat(64);

function receipt(): ZaicodeQualityEvidenceReceipt {
  return {
    goalId: GOAL,
    policyVersion: 1,
    obligationId: "behavioral_verification",
    evidenceKind: "test_receipt",
    evidenceId: "tool:call-1",
    executionId: "call-1",
    producerId: "host:runtime-tool",
    sourceFingerprint: SOURCE,
    result: "PASS",
    recordedAt: "2026-11-27T01:00:00.000Z",
    summary: "$ pnpm test\nPASS",
  };
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "zcode-quality-bridge-"));
}

test("stored v4/quality_evidence entries reach the resolver unchanged", async () => {
  const root = workspace();
  try {
    const stored = receipt();
    const resolver = createHostQualityEvidenceResolver({
      auditsRoot: join(root, "no-audits"),
      workspacePath: root,
      sessionStore: {
        sessionEntries: async (query: { type?: string }) =>
          query.type === "v4/quality_evidence"
            ? [{ id: "quality-evidence:tool:call-1", sessionID: "s", type: query.type, data: stored, time: { created: 1, updated: 1 } }]
            : [],
      } as never,
    });
    const receipts = await resolver({
      sessionId: "s",
      targetId: GOAL,
      objective: "implement it",
      workspaceRoot: root,
      sourceFingerprint: SOURCE,
      policyVersion: 1,
    });
    assert.equal(receipts.length, 1);
    assert.deepEqual(receipts[0], stored);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed records are skipped and an unreadable store adds nothing", async () => {
  const root = workspace();
  try {
    const resolver = createHostQualityEvidenceResolver({
      auditsRoot: join(root, "no-audits"),
      workspacePath: root,
      sessionStore: {
        sessionEntries: async () => [
          { id: "bad", sessionID: "s", type: "v4/quality_evidence", data: { nope: true }, time: { created: 1, updated: 1 } },
        ],
      } as never,
    });
    assert.equal(
      (await resolver({ sessionId: "s", targetId: GOAL, workspaceRoot: root, sourceFingerprint: SOURCE }))
        .length,
      0,
    );

    const failing = createHostQualityEvidenceResolver({
      auditsRoot: join(root, "no-audits"),
      workspacePath: root,
      sessionStore: {
        sessionEntries: async () => {
          throw new Error("database is gone");
        },
      } as never,
    });
    assert.equal(
      (await failing({ sessionId: "s", targetId: GOAL, workspaceRoot: root, sourceFingerprint: SOURCE }))
        .length,
      0,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
