import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  operatorIngressCacheDir,
  operatorTaskCarrierPath,
  operatorTaskDeliveryPath,
  publishOperatorTaskCarrier,
  removeOperatorTaskCarrier,
  revokeOperatorIngressReceipts,
} from "../src/zcode-protocol-v4/commands/operator-task-carrier.js";
import {
  operatorIngressDigest,
  resolveOperatorIngressPython,
} from "../src/zcode-protocol-v4/commands/operator-ingress.js";
import {
  operatorIngressQuarantineDir,
  operatorIngressRevocationFencePath,
} from "../src/zcode-protocol-v4/commands/operator-ingress-revocation.js";
import { reservePendingInputById } from "../../core/src/runtime/methods/steering.js";

const OPERATOR = { origin: "real_user", humanAuthored: true } as const;
const SAIPEN_ROOT = resolve(
  process.env.SAIPEN_HOME || "V:/___VAC/__K/__CODE/_AI_STUFF_AGENTIC/_SAIPEN",
);

function seedSealedIngressFile(
  project: string,
  input: {
    ingressId: string;
    messageId: string;
    text: string;
    sessionId: string;
    consumed?: boolean;
    consumedBy?: string | null;
  },
): string {
  const dir = operatorIngressCacheDir(project);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${input.ingressId}.json`);
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        ingress_id: input.ingressId,
        message_id: input.messageId,
        delivery_id: input.messageId,
        request_text: input.text,
        request_digest: operatorIngressDigest(input.text),
        session_id: input.sessionId,
        destination_op: "start",
        consumed: input.consumed === true,
        consumed_by: input.consumedBy ?? null,
        consumed_at: null,
        created_at: new Date().toISOString(),
        witness: "operator_carrier",
        operator_origin: {
          schema: 1,
          event_id: input.messageId,
          request_digest: operatorIngressDigest(input.text),
          signature: "sealed-proof",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  return filePath;
}

function querySaipenActiveIngressIds(project: string, sessionId: string): string[] | null {
  const engineDir = join(SAIPEN_ROOT, "tools");
  if (!existsSync(join(engineDir, "saipen_engine", "operator_task.py"))) return null;
  const python = resolveOperatorIngressPython();
  const stdout = execFileSync(
    python,
    [
      "-c",
      [
        "import json, sys",
        `sys.path.insert(0, ${JSON.stringify(engineDir)})`,
        "from saipen_engine.operator_task import active_host_ingress",
        "records = active_host_ingress(sys.argv[1], sys.argv[2])",
        "print(json.dumps([r.get('ingress_id') for r in records]))",
      ].join("; "),
      project,
      sessionId,
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  return JSON.parse(stdout.trim()) as string[];
}

test("T-752 C1: editing a queued message increments revision_id and revokes prior sealed ingress receipts", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t752-edit-"));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  try {
    const messageId = "queue_edit_rev_1";
    const sessionId = "sess_t752_edit";

    const v1 = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "first version of task",
      messageId,
      sessionId,
      provenance: OPERATOR,
    });
    assert.ok(v1);
    assert.equal(v1.revision, 1);
    assert.match(v1.revisionId, /^queue_edit_rev_1:r1:[0-9a-f]{12}$/);

    // Simulate a sealed ingress receipt written for v1
    const v1IngressFile = seedSealedIngressFile(project, {
      ingressId: "ing-v1-sealed",
      messageId,
      text: "first version of task",
      sessionId,
    });

    // Idempotent re-publish of the same digest preserves revision 1 and keeps v1 ingress active
    const v1Again = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "first version of task",
      messageId,
      sessionId,
      provenance: OPERATOR,
    });
    assert.ok(v1Again);
    assert.equal(v1Again.revision, 1);
    assert.equal(v1Again.revisionId, v1.revisionId);
    assert.equal(v1Again.revokedIngressIds.length, 0);
    assert.equal(JSON.parse(readFileSync(v1IngressFile, "utf8")).consumed, false);

    // Edit to v2: must revoke v1 ingress receipt (stripping operator_origin) and bump revision
    const v2 = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "second revised version of task",
      messageId,
      sessionId,
      provenance: OPERATOR,
    });
    assert.ok(v2);
    assert.equal(v2.revision, 2);
    assert.notEqual(v2.revisionId, v1.revisionId);
    assert.deepEqual(v2.revokedIngressIds, ["ing-v1-sealed"]);
    assert.equal(readFileSync(v2.path, "utf8"), "second revised version of task");

    const v1Record = JSON.parse(
      readFileSync(
        join(operatorIngressQuarantineDir(project, messageId), "ing-v1-sealed.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    assert.equal(
      existsSync(v1IngressFile),
      false,
      "quarantined receipt must leave the active ingress namespace",
    );
    assert.equal(v1Record.consumed, true);
    assert.equal(v1Record.revoked, true);
    assert.equal(v1Record.revoked_reason, "superseded");
    assert.equal(v1Record.superseded_by_revision, v2.revisionId);
    assert.equal("operator_origin" in v1Record, false, "sealed origin proof must be stripped");
    const fence = JSON.parse(
      readFileSync(operatorIngressRevocationFencePath(project, messageId), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(fence.reason, "superseded");
    assert.equal(fence.keep_digest, operatorIngressDigest("second revised version of task"));
    assert.equal(fence.keep_revision_id, v2.revisionId);
    assert.equal(fence.state, "complete");

    const activeIds = querySaipenActiveIngressIds(project, sessionId);
    if (activeIds !== null) {
      assert.equal(
        activeIds.includes("ing-v1-sealed"),
        false,
        "SAIPEN active_host_ingress must never return a superseded revision",
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-752 C2: cancelling revokes retained sealed ingress receipts, writes cancelled tombstone, and blocks late publish", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t752-cancel-"));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  try {
    const messageId = "queue_cancel_fence_1";
    const sessionId = "sess_t752_cancel";

    const pub = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "do not run after cancel",
      messageId,
      sessionId,
      provenance: OPERATOR,
    });
    assert.ok(pub);

    const ingressFile = seedSealedIngressFile(project, {
      ingressId: "ing-cancel-sealed",
      messageId,
      text: "do not run after cancel",
      sessionId,
    });
    // An unrelated message's ingress receipt must remain untouched
    const siblingFile = seedSealedIngressFile(project, {
      ingressId: "ing-sibling-sealed",
      messageId: "queue_other_msg",
      text: "unrelated active task",
      sessionId,
    });

    const removed = await removeOperatorTaskCarrier(project, messageId);
    assert.deepEqual(removed.revokedIngressIds, ["ing-cancel-sealed"]);
    assert.equal(existsSync(operatorTaskCarrierPath(project, messageId)), false);

    const revoked = JSON.parse(
      readFileSync(
        join(operatorIngressQuarantineDir(project, messageId), "ing-cancel-sealed.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    assert.equal(
      existsSync(ingressFile),
      false,
      "cancelled receipt must leave the active ingress namespace",
    );
    assert.equal(revoked.consumed, true);
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.revoked_reason, "cancelled");
    assert.equal("operator_origin" in revoked, false);
    const fence = JSON.parse(
      readFileSync(operatorIngressRevocationFencePath(project, messageId), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(fence.reason, "cancelled");
    assert.equal(fence.state, "complete");

    const sibling = JSON.parse(readFileSync(siblingFile, "utf8")) as Record<string, unknown>;
    assert.equal(sibling.consumed, false, "sibling message ingress must stay intact");

    const tombstone = JSON.parse(
      readFileSync(operatorTaskDeliveryPath(project, messageId), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(tombstone.state, "cancelled");
    assert.equal(tombstone.disposition, "CANCELLED");

    // Late/racing publish for the cancelled message must be fenced
    const resurrected = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "late racing publish",
      messageId,
      sessionId,
      provenance: OPERATOR,
    });
    assert.equal(resurrected, null, "cancelled message must never be resurrected");
    assert.equal(existsSync(operatorTaskCarrierPath(project, messageId)), false);

    const activeIds = querySaipenActiveIngressIds(project, sessionId);
    if (activeIds !== null) {
      assert.deepEqual(activeIds, ["ing-sibling-sealed"]);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-752 C3: genuinely consumed SAIPEN ingress receipt is not overwritten by a late cancel revocation", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t752-consumed-"));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  try {
    const messageId = "queue_consumed_1";
    const file = seedSealedIngressFile(project, {
      ingressId: "ing-already-consumed",
      messageId,
      text: "already started task",
      sessionId: "sess_consumed",
      consumed: true,
      consumedBy: "SRC-001",
    });

    const revoked = await revokeOperatorIngressReceipts(project, messageId, {
      reason: "cancelled",
    });
    assert.deepEqual(revoked.revokedIngressIds, []);
    assert.deepEqual(revoked.consumedIngressIds, ["ing-already-consumed"]);
    assert.equal(revoked.admissionAuthoritative, true);
    assert.equal(revoked.fenceState, "complete");
    const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.equal(record.consumed_by, "SRC-001");
    assert.equal(record.revoked, undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-752 C4: reservePendingInputById refuses reservation while an edit is in flight (pendingInputEdits fence)", async () => {
  const fakeRuntime = {
    permissionFullAccessPending: false,
    pendingInputReservations: new Map<string, string>(),
    pendingInputEdits: new Set<string>(["queue_editing_1"]),
    activeTurn: {
      turnId: "turn_1",
      pendingInputs: [{ id: "queue_editing_1", turnId: "turn_1" }],
      traceContext: { traceId: "tr_1" },
    },
    sessionId: "sess_edit_fence",
    createEvent: () => ({}),
    appendEvent: async () => undefined,
  };

  const whileEditing = await reservePendingInputById.call(fakeRuntime as never, {
    pendingInputId: "queue_editing_1",
    reservationId: "res_1",
    traceContext: { traceId: "tr_1" } as never,
  });
  assert.equal(whileEditing, false, "reservation must be refused while edit is in flight");
  assert.equal(fakeRuntime.pendingInputReservations.has("queue_editing_1"), false);

  fakeRuntime.pendingInputEdits.delete("queue_editing_1");
  const afterEdit = await reservePendingInputById.call(fakeRuntime as never, {
    pendingInputId: "queue_editing_1",
    reservationId: "res_1",
    traceContext: { traceId: "tr_1" } as never,
  });
  assert.equal(afterEdit, true, "reservation succeeds once edit fence is released");
  assert.equal(fakeRuntime.pendingInputReservations.get("queue_editing_1"), "res_1");
});
