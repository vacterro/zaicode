import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import { retryUnresolvedOperatorIngressRevocations } from "../src/zcode-protocol-v4/commands/operator-ingress-unresolved-retry.js";
import { createReplacementSingleFlight } from "../src/zcode-protocol/server-operations.js";
import {
  operatorIngressDigest,
} from "../src/zcode-protocol-v4/commands/operator-ingress.js";
import {
  operatorIngressCacheDir,
  operatorIngressRevocationFencePath,
  readOperatorIngressRevocationFence,
  revokeOperatorIngressReceipts,
  type OperatorIngressRevocationDeps,
} from "../src/zcode-protocol-v4/commands/operator-ingress-revocation.js";

// T-756 / MODE2-42 §4-§5: atomic file write is not transactional concurrency,
// and a loaded-session scan is not single-flight creation.

const BASE_DEPS: OperatorIngressRevocationDeps = {
  exists: existsSync,
  mkdir: fsp.mkdir,
  open: fsp.open,
  readdir: fsp.readdir,
  readFile: fsp.readFile,
  rename: fsp.rename,
  rm: fsp.rm,
  writeFile: fsp.writeFile,
  sleep: async () => undefined,
};

function seedReceipt(
  project: string,
  input: {
    ingressId: string;
    messageId: string;
    text: string;
    revisionId?: string;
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
        ...(input.revisionId ? { revision_id: input.revisionId } : {}),
        session_id: "sess-t756",
        destination_op: "start",
        consumed: false,
        consumed_by: null,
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

function projectOf(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  return project;
}

function fenceOf(project: string, messageId: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(operatorIngressRevocationFencePath(project, messageId), "utf8"),
  ) as Record<string, unknown>;
}

test("T-756 C1: a cancel racing a supersession settles on terminal cancellation", async () => {
  const project = projectOf("zcode-t756-race-cancel-");
  try {
    const receipt = seedReceipt(project, {
      ingressId: "ing-c1",
      messageId: "msg-c1",
      text: "racing revision",
      revisionId: "msg-c1:r1:racing",
    });
    const nextDigest = operatorIngressDigest("edited revision");
    const [cancel, supersede] = await Promise.all([
      revokeOperatorIngressReceipts(project, "msg-c1", { reason: "cancelled" }),
      revokeOperatorIngressReceipts(project, "msg-c1", {
        reason: "superseded",
        keepDigest: nextDigest,
        supersededByRevisionId: "msg-c1:r2:edited",
      }),
    ]);
    const fence = fenceOf(project, "msg-c1");
    assert.equal(fence.reason, "cancelled", "cancellation is terminal, never downgraded");
    assert.equal(cancel.admissionAuthoritative, true);
    assert.ok(
      supersede.admissionAuthoritative,
      "whichever order won, the message never retains usable authority",
    );
    assert.equal(existsSync(receipt), false, "the racing revision left the active namespace");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("T-756 C2: a late older revision cannot rewrite a newer fence", async () => {
  const project = projectOf("zcode-t756-race-order-");
  try {
    const keptText = "newer revision";
    const keptDigest = operatorIngressDigest(keptText);
    const kept = seedReceipt(project, {
      ingressId: "ing-c2-kept",
      messageId: "msg-c2",
      text: keptText,
      revisionId: `msg-c2:r2:${keptDigest.slice(0, 12)}`,
    });
    const newer = await revokeOperatorIngressReceipts(project, "msg-c2", {
      reason: "superseded",
      keepDigest: keptDigest,
      supersededByRevisionId: `msg-c2:r2:${keptDigest.slice(0, 12)}`,
    });
    assert.equal(newer.admissionAuthoritative, true);

    const older = await revokeOperatorIngressReceipts(project, "msg-c2", {
      reason: "superseded",
      keepDigest: operatorIngressDigest("older revision"),
      supersededByRevisionId: "msg-c2:r1:older",
    });
    assert.equal(older.supersededByNewerFence, true);
    assert.equal(older.admissionAuthoritative, true);
    const fence = fenceOf(project, "msg-c2");
    assert.equal(fence.superseded_by_revision, `msg-c2:r2:${keptDigest.slice(0, 12)}`);
    assert.ok(
      existsSync(kept),
      "older cleanup must not revoke the revision the newer fence keeps",
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("T-756 C3: digest equality is not revision identity", async () => {
  const project = projectOf("zcode-t756-revision-identity-");
  try {
    const text = "resend with identical bytes";
    const digest = operatorIngressDigest(text);
    const stale = seedReceipt(project, {
      ingressId: "ing-c3-stale",
      messageId: "msg-c3",
      text,
      revisionId: `msg-c3:r1:${digest.slice(0, 12)}`,
    });
    const result = await revokeOperatorIngressReceipts(project, "msg-c3", {
      reason: "superseded",
      keepDigest: digest,
      supersededByRevisionId: `msg-c3:r2:${digest.slice(0, 12)}`,
    });
    assert.equal(result.status, "complete");
    assert.deepEqual(result.revokedIngressIds, ["ing-c3-stale"]);
    assert.equal(
      existsSync(stale),
      false,
      "an older revision with the same digest is still a stale revision",
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("T-756 C4: an unwritable fence leaves a durable obligation that a trusted retry clears", async () => {
  const project = projectOf("zcode-t756-obligation-");
  try {
    seedReceipt(project, {
      ingressId: "ing-c4",
      messageId: "msg-c4",
      text: "cancelled while the disk refused the fence",
      revisionId: "msg-c4:r1:c4",
    });
    const fenceBlocked = async (path: string | URL, flags?: string) => {
      const value = String(path);
      if (
        value.includes(`${sep}ingress-revocations${sep}`) &&
        !value.includes(`${sep}unresolved${sep}`) &&
        !value.endsWith(".lock")
      ) {
        throw new Error("EPERM: authority directory not writable");
      }
      return fsp.open(path, flags ?? "r");
    };
    const first = await revokeOperatorIngressReceipts(
      project,
      "msg-c4",
      { reason: "cancelled", source: "queue.delete" },
      {
        ...BASE_DEPS,
        open: fenceBlocked as typeof fsp.open,
      },
    );
    assert.equal(first.admissionAuthoritative, false);
    assert.equal(first.status, "failed");
    assert.ok(first.obligationPath, "the incomplete revocation is durable, not a log line");
    const obligationPath = first.obligationPath;
    assert.ok(obligationPath && existsSync(obligationPath));
    const obligation = JSON.parse(readFileSync(String(obligationPath), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(obligation.reason, "cancelled");
    assert.equal(obligation.attempts, 1);
    assert.equal(obligation.source, "queue.delete");
    assert.equal(await readOperatorIngressRevocationFence(project, "msg-c4"), null);

    const retry = await retryUnresolvedOperatorIngressRevocations(project);
    assert.equal(retry.attempted, 1);
    assert.equal(retry.resolved, 1);
    assert.equal(retry.remaining, 0);
    assert.equal(existsSync(String(obligationPath)), false, "resolution clears the obligation");
    const fence = await readOperatorIngressRevocationFence(project, "msg-c4");
    assert.equal(fence?.reason, "cancelled");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("T-756 C5: an unreadable existing fence refuses a supersession instead of guessing order", async () => {
  const project = projectOf("zcode-t756-unreadable-fence-");
  try {
    const fencePath = operatorIngressRevocationFencePath(project, "msg-c5");
    mkdirSync(join(project, ".saipen", "cache", "ingress-revocations"), { recursive: true });
    writeFileSync(fencePath, "{not json", "utf8");
    const result = await revokeOperatorIngressReceipts(project, "msg-c5", {
      reason: "superseded",
      keepDigest: operatorIngressDigest("next"),
      supersededByRevisionId: "msg-c5:r2:next",
    });
    assert.equal(result.admissionAuthoritative, false);
    assert.equal(result.failures[0]?.code, "REVOCATION_FENCE_UNREADABLE");
    assert.ok(result.obligationPath, "the refusal is durable for a later trusted retry");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

type FakeRecord = {
  app: { sessionId: string };
  parentSessionId?: string;
  taskType: string;
  workspace: { workspaceKey: string };
};

function fakeContext(): {
  context: ZCodeProtocolAgentServerContext;
  sessions: Map<string, FakeRecord>;
} {
  const sessions = new Map<string, FakeRecord>();
  const context = {
    sessions,
    logger: { info() {}, warn() {} },
    deps: {},
  } as unknown as ZCodeProtocolAgentServerContext;
  return { context, sessions };
}

function replacementRecord(
  sessionId: string,
  parentSessionId: string,
  workspaceKey: string,
): Record<string, unknown> {
  return {
    app: { sessionId },
    parentSessionId,
    taskType: "interactive",
    workspace: { workspaceKey },
  };
}

test("T-756 S1: two simultaneous create requests materialize exactly one replacement", async () => {
  const { context, sessions } = fakeContext();
  const workspaceKey = "V:/Projects/Alpha";
  const parentSessionId = "sess_missing_original";
  let creations = 0;
  const findLoaded = () => {
    for (const record of sessions.values()) {
      if (record.parentSessionId === parentSessionId && record.workspace.workspaceKey === workspaceKey) {
        return record as never;
      }
    }
    return null;
  };
  const create = async () => {
    creations += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    sessions.set(
      "sess_replacement_one",
      replacementRecord("sess_replacement_one", parentSessionId, workspaceKey) as unknown as FakeRecord,
    );
    return { sessionId: "sess_replacement_one" };
  };
  const run = () =>
    createReplacementSingleFlight({
      context,
      workspaceKey,
      parentSessionId,
      findLoaded,
      findPersisted: async () => null,
      project: async (record) => ({ value: { sessionId: record.app.sessionId } }),
      create,
    });

  const [first, second] = await Promise.all([run(), run()]);
  assert.deepEqual(first, { sessionId: "sess_replacement_one" });
  assert.deepEqual(second, { sessionId: "sess_replacement_one" });
  assert.equal(creations, 1, "only one replacement is materialized");
});

test("T-756 S2: a failed creation releases the slot so recovery can retry", async () => {
  const { context, sessions } = fakeContext();
  const workspaceKey = "V:/Projects/Alpha";
  const parentSessionId = "sess_missing_original";
  let creations = 0;
  const findLoaded = () => {
    for (const record of sessions.values()) {
      if (record.parentSessionId === parentSessionId) return record as never;
    }
    return null;
  };
  const create = async () => {
    creations += 1;
    if (creations === 1) throw new Error("materialize failed");
    await new Promise((resolve) => setTimeout(resolve, 10));
    sessions.set(
      "sess_replacement_retry",
      replacementRecord("sess_replacement_retry", parentSessionId, workspaceKey) as unknown as FakeRecord,
    );
    return { sessionId: "sess_replacement_retry" };
  };
  const run = () =>
    createReplacementSingleFlight({
      context,
      workspaceKey,
      parentSessionId,
      findLoaded,
      findPersisted: async () => null,
      project: async (record) => ({ value: { sessionId: record.app.sessionId } }),
      create,
    });

  const [first, second] = await Promise.allSettled([run(), run()]);
  assert.equal(first.status, "rejected");
  assert.equal(second.status, "fulfilled");
  assert.equal(creations, 2, "the retry is a fresh serialized attempt, not a duplicate");
});

test("T-756 S3: two independent recovery incidents keep their own replacements", async () => {
  const { context } = fakeContext();
  const workspaceKey = "V:/Projects/Alpha";
  const creations: string[] = [];
  const run = (parentSessionId: string, sessionId: string) =>
    createReplacementSingleFlight({
      context,
      workspaceKey,
      parentSessionId,
      findLoaded: () => null,
      findPersisted: async () => null,
      project: async (record) => ({ value: { sessionId: record.app.sessionId } }),
      create: async () => {
        creations.push(sessionId);
        return { sessionId };
      },
    });
  const [a, b] = await Promise.all([
    run("sess_incident_a", "sess_replacement_a"),
    run("sess_incident_b", "sess_replacement_b"),
  ]);
  assert.deepEqual(a, { sessionId: "sess_replacement_a" });
  assert.deepEqual(b, { sessionId: "sess_replacement_b" });
  assert.equal(creations.length, 2);
});

test("T-756 S4: a persisted replacement that is not loaded is reused, never duplicated", async () => {
  const { context } = fakeContext();
  let created = false;
  const result = await createReplacementSingleFlight({
    context,
    workspaceKey: "V:/Projects/Alpha",
    parentSessionId: "sess_missing_original",
    findLoaded: () => null,
    findPersisted: async () => "sess_replacement_persisted",
    project: async () => {
      throw new Error("no loaded record should exist");
    },
    create: async () => {
      created = true;
      return { sessionId: "sess_should_not_exist" };
    },
  });
  assert.deepEqual(result, { sessionId: "sess_replacement_persisted" });
  assert.equal(created, false);
});

test("T-756 S5: an unrelated new conversation never binds to a recovery incident", async () => {
  const { context, sessions } = fakeContext();
  const workspaceKey = "V:/Projects/Alpha";
  sessions.set(
    "sess_manual_new",
    replacementRecord("sess_manual_new", "sess_some_other_parent", workspaceKey) as unknown as FakeRecord,
  );
  const result = await createReplacementSingleFlight({
    context,
    workspaceKey,
    parentSessionId: "sess_missing_original",
    findLoaded: () => {
      for (const record of sessions.values()) {
        if (record.parentSessionId === "sess_missing_original") return record as never;
      }
      return null;
    },
    findPersisted: async () => null,
    project: async (record) => ({ value: { sessionId: record.app.sessionId } }),
    create: async () => {
      sessions.set(
        "sess_replacement_own",
        replacementRecord(
          "sess_replacement_own",
          "sess_missing_original",
          workspaceKey,
        ) as unknown as FakeRecord,
      );
      return { sessionId: "sess_replacement_own" };
    },
  });
  assert.deepEqual(result, { sessionId: "sess_replacement_own" });
});

function queueHarness(): {
  host: Record<string, unknown>;
  project: string;
  cleanup: () => void;
} {
  const project = mkdtempSync(join(tmpdir(), "zcode-t756-handler-"));
  const itemDir = join(project, ".saipen", "cache", "operator-task", "queue_01a24bd1");
  mkdirSync(itemDir, { recursive: true });
  writeFileSync(join(itemDir, "operator-task.txt"), "pending message");
  const record = {
    app: {
      sessionId: "sess_t756",
      removeQueueItem: async () => true,
    },
    workspace: { workspacePath: project },
  };
  const host: Record<string, unknown> = {
    getRecord: () => record,
    getQueueItem: () => ({ queueItemId: "queue_01a24bd1", dispatch: { state: "queued" } }),
    logger: { info() {}, warn() {} },
  };
  return { host, project, cleanup: () => rmSync(project, { recursive: true, force: true }) };
}

async function cancelQueueItem(host: unknown): Promise<string> {
  try {
    await NATIVE_HANDLERS.deleteQueueItem(
      host as never,
      {
        sessionId: "sess_t756",
        commandId: "cmd-t756-cancel",
        type: "deleteQueueItem",
        payload: { queueItemId: "queue_01a24bd1" },
      } as never,
    );
    return "accepted";
  } catch (error) {
    return (error as { reasonCode?: string }).reasonCode ?? String(error);
  }
}

test("T-756 H1: an unwritable fence settles locally and keeps a durable obligation", async () => {
  const { host, project, cleanup } = queueHarness();
  try {
    const fencePath = operatorIngressRevocationFencePath(project, "queue_01a24bd1");
    mkdirSync(join(project, ".saipen", "cache", "ingress-revocations"), { recursive: true });
    // A directory at the fence path makes the atomic rename fail on every
    // platform while the lock slot is still creatable.
    mkdirSync(fencePath, { recursive: true });
    assert.equal(await cancelQueueItem(host), "accepted");
    const digest = createHash("sha256").update("queue_01a24bd1", "utf8").digest("hex");
    const obligationPath = join(
      project,
      ".saipen",
      "cache",
      "ingress-revocations",
      "unresolved",
      `${digest}.json`,
    );
    assert.ok(
      existsSync(obligationPath),
      "the local cancellation left a retryable authority obligation",
    );
    const obligation = JSON.parse(readFileSync(obligationPath, "utf8")) as Record<string, unknown>;
    assert.equal(obligation.reason, "cancelled");
    assert.equal(obligation.message_id, "queue_01a24bd1");
  } finally {
    cleanup();
  }
});

test("T-756 H2: a cancellation whose authority cannot even be recorded is not acknowledged", async () => {
  const { host, project, cleanup } = queueHarness();
  try {
    const revokedDir = join(project, ".saipen", "cache", "ingress-revocations");
    mkdirSync(revokedDir, { recursive: true });
    // The fence path is a directory AND the obligation directory is a file, so
    // neither the fence nor the durable obligation can be written: there is no
    // truthful success to report.
    mkdirSync(operatorIngressRevocationFencePath(project, "queue_01a24bd1"), {
      recursive: true,
    });
    writeFileSync(join(revokedDir, "unresolved"), "not a directory", "utf8");
    assert.equal(await cancelQueueItem(host), "fault.command.queueRevocationPending");
  } finally {
    cleanup();
  }
});
