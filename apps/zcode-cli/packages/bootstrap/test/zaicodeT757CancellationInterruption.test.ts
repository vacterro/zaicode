import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cancelOperatorTask } from "../src/zcode-protocol-v4/commands/operator-task-cancellation.js";
import { readUnresolvedOperatorIngressRevocation } from "../src/zcode-protocol-v4/commands/operator-ingress-revocation-obligation.js";
import { retryUnresolvedOperatorIngressRevocations } from "../src/zcode-protocol-v4/commands/operator-ingress-unresolved-retry.js";
import {
  operatorIngressCacheDir,
  operatorIngressRevocationFencePath,
  readOperatorIngressRevocationFence,
  revokeOperatorIngressReceipts,
} from "../src/zcode-protocol-v4/commands/operator-ingress-revocation.js";
import { operatorIngressDigest } from "../src/zcode-protocol-v4/commands/operator-ingress.js";

// T-757 / MODE2-42 §3-§4: the crash window between local removal and fence
// publication, and the revision cycle A -> B -> A.

const MESSAGE_ID = "queue_01a24bd1";

function projectOf(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  return project;
}

function intentPathOf(project: string): string {
  const digest = createHash("sha256").update(MESSAGE_ID, "utf8").digest("hex");
  return join(
    project,
    ".saipen",
    "cache",
    "ingress-revocations",
    "unresolved",
    `${digest}.json`,
  );
}

function seedReceipt(
  project: string,
  input: { ingressId: string; text: string; revisionId: string },
): string {
  const dir = operatorIngressCacheDir(project);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${input.ingressId}.json`);
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        ingress_id: input.ingressId,
        message_id: MESSAGE_ID,
        delivery_id: MESSAGE_ID,
        request_text: input.text,
        request_digest: operatorIngressDigest(input.text),
        revision_id: input.revisionId,
        session_id: "sess-t757",
        consumed: false,
        created_at: new Date().toISOString(),
        witness: "operator_carrier",
        operator_origin: { schema: 1, event_id: MESSAGE_ID, signature: "sealed-proof" },
      },
      null,
      2,
    ),
    "utf8",
  );
  return filePath;
}

test("T-757 I1: an interrupted cancellation settles from the durable intent", async () => {
  const project = projectOf("zcode-t757-interrupt-");
  try {
    seedReceipt(project, {
      ingressId: "ing-intent",
      text: "cancelled, then the process died",
      revisionId: `${MESSAGE_ID}:r1:intent`,
    });
    // The operator's intent landed; the process died before the queue removal
    // and before any fence write.
    const intentPath = intentPathOf(project);
    mkdirSync(join(project, ".saipen", "cache", "ingress-revocations", "unresolved"), {
      recursive: true,
    });
    writeFileSync(
      intentPath,
      JSON.stringify({
        schema: 1,
        message_id: MESSAGE_ID,
        reason: "cancelled",
        keep_digest: null,
        keep_revision_id: null,
        superseded_by_revision: null,
        source: "queue.delete",
        attempts: 0,
        pending_settlement: true,
        first_failed_at: new Date().toISOString(),
        last_attempt_at: new Date().toISOString(),
        failures: [],
      }),
      "utf8",
    );
    assert.equal(await readOperatorIngressRevocationFence(project, MESSAGE_ID), null);

    const retry = await retryUnresolvedOperatorIngressRevocations(project);
    assert.equal(retry.attempted, 1);
    assert.equal(retry.resolved, 1);
    assert.equal(retry.remaining, 0);
    const fence = await readOperatorIngressRevocationFence(project, MESSAGE_ID);
    assert.equal(fence?.reason, "cancelled");
    assert.equal(existsSync(intentPath), false, "settling clears the intent");
    assert.equal(existsSync(join(operatorIngressCacheDir(project), "ing-intent.json")), false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("T-757 I2: a cancel that does not remove leaves no cancellation intent behind", async () => {
  const project = projectOf("zcode-t757-no-removal-");
  try {
    const result = await cancelOperatorTask(project, MESSAGE_ID, async () => false);
    assert.equal(result.removed, false);
    assert.equal(result.revocation, null);
    assert.equal(
      await readUnresolvedOperatorIngressRevocation(project, MESSAGE_ID),
      null,
      "an unsettled cancel must not fence a message that is still live",
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("T-757 I3: A -> B -> A keeps only the newest revision and never reactivates A", async () => {
  const project = projectOf("zcode-t757-aba-");
  try {
    const textA = "payload A";
    const textB = "payload B";
    const digestA = operatorIngressDigest(textA);
    const digestB = operatorIngressDigest(textB);
    const revA1 = `${MESSAGE_ID}:r1:${digestA.slice(0, 12)}`;
    const revB = `${MESSAGE_ID}:r2:${digestB.slice(0, 12)}`;
    const revA3 = `${MESSAGE_ID}:r3:${digestA.slice(0, 12)}`;

    // The cycle is sequential in reality: each revision is published before it
    // supersedes the previous one.
    const firstA = seedReceipt(project, { ingressId: "ing-a1", text: textA, revisionId: revA1 });
    const firstB = seedReceipt(project, { ingressId: "ing-b", text: textB, revisionId: revB });
    await revokeOperatorIngressReceipts(project, MESSAGE_ID, {
      reason: "superseded",
      keepDigest: digestB,
      supersededByRevisionId: revB,
    });
    const secondA = seedReceipt(project, { ingressId: "ing-a3", text: textA, revisionId: revA3 });
    await revokeOperatorIngressReceipts(project, MESSAGE_ID, {
      reason: "superseded",
      keepDigest: digestA,
      supersededByRevisionId: revA3,
    });

    const fence = await readOperatorIngressRevocationFence(project, MESSAGE_ID);
    assert.equal(fence?.superseded_by_revision, revA3);
    assert.equal(existsSync(firstA), false, "the oldest revision stays revoked");
    assert.equal(existsSync(firstB), false, "the middle revision is superseded");
    assert.ok(existsSync(secondA), "the newest revision survives its own supersession fence");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("T-757 I4: a stale A revision replayed after A3 cannot win the fence back", async () => {
  const project = projectOf("zcode-t757-replay-");
  try {
    const textA = "payload A";
    const digestA = operatorIngressDigest(textA);
    const revA1 = `${MESSAGE_ID}:r1:${digestA.slice(0, 12)}`;
    const revA3 = `${MESSAGE_ID}:r3:${digestA.slice(0, 12)}`;
    const stale = seedReceipt(project, { ingressId: "ing-a1", text: textA, revisionId: revA1 });
    const newest = seedReceipt(project, { ingressId: "ing-a3", text: textA, revisionId: revA3 });

    await revokeOperatorIngressReceipts(project, MESSAGE_ID, {
      reason: "superseded",
      keepDigest: digestA,
      supersededByRevisionId: revA3,
    });
    const replay = await revokeOperatorIngressReceipts(project, MESSAGE_ID, {
      reason: "superseded",
      keepDigest: digestA,
      supersededByRevisionId: revA1,
    });
    assert.equal(replay.supersededByNewerFence, true);
    const fence = await readOperatorIngressRevocationFence(project, MESSAGE_ID);
    assert.equal(fence?.superseded_by_revision, revA3);
    assert.equal(existsSync(stale), false);
    assert.ok(existsSync(newest));
    assert.equal(
      JSON.parse(readFileSync(operatorIngressRevocationFencePath(project, MESSAGE_ID), "utf8"))
        .superseded_by_revision,
      revA3,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
