import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import {
  operatorIngressDigest,
  resolveOperatorIngressPython,
} from "../src/zcode-protocol-v4/commands/operator-ingress.js";
import {
  operatorIngressCacheDir,
  operatorIngressQuarantineDir,
  operatorIngressRevocationFencePath,
  revokeOperatorIngressReceipts,
  type OperatorIngressRevocationDeps,
} from "../src/zcode-protocol-v4/commands/operator-ingress-revocation.js";

// T-755 loads the SAIPEN engine that owns the admission boundary. The installed
// writable home may lag the project source (the launcher falls back to
// AppData/saipen/scheduled-source); this test must exercise the source engine
// that the cohort installs, so it does not inherit a stale SAIPEN_HOME.
const SAIPEN_ROOT = resolve("V:/___VAC/__K/__CODE/_AI_STUFF_AGENTIC/_SAIPEN");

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
        ...(input.revisionId ? { revision_id: input.revisionId } : {}),
        session_id: "sess-t755",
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

function saipenActiveIds(project: string): string[] {
  const engineDir = join(SAIPEN_ROOT, "tools");
  assert.ok(
    existsSync(join(engineDir, "saipen_engine", "operator_task.py")),
    `SAIPEN engine missing at ${engineDir}`,
  );
  const stdout = execFileSync(
    resolveOperatorIngressPython(),
    [
      "-c",
      [
        "import json, sys",
        `sys.path.insert(0, ${JSON.stringify(engineDir)})`,
        "from saipen_engine.operator_task import active_host_ingress",
        "records = active_host_ingress(sys.argv[1])",
        "print(json.dumps([r.get('ingress_id') for r in records]))",
      ].join("; "),
      project,
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  return JSON.parse(stdout.trim()) as string[];
}

function saipenAdmit(project: string, payload: Record<string, unknown>): Record<string, unknown> {
  const engineDir = join(SAIPEN_ROOT, "tools");
  const stdout = execFileSync(
    resolveOperatorIngressPython(),
    [
      "-c",
      [
        "import json, sys",
        `sys.path.insert(0, ${JSON.stringify(engineDir)})`,
        "from saipen_engine.operator_task import admit_host_ingress",
        "print(json.dumps(admit_host_ingress(json.loads(sys.argv[2]), sys.argv[1])))",
      ].join("; "),
      project,
      JSON.stringify(payload),
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

test("T-755 R1: a message with no ingress directory still gets an authoritative fence", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t755-nomatch-"));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  try {
    const result = await revokeOperatorIngressReceipts(project, "msg-none", {
      reason: "cancelled",
    });
    assert.equal(result.status, "no_match");
    assert.equal(result.admissionAuthoritative, true);
    assert.equal(result.cleanupComplete, true);
    assert.equal(result.fenceState, "no_match");
    const fence = JSON.parse(
      readFileSync(operatorIngressRevocationFencePath(project, "msg-none"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(fence.reason, "cancelled");
    assert.equal(fence.state, "no_match");
    assert.equal(fence.message_id, "msg-none");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-755 R2: an unreadable receipt is reported, never silently treated as no match", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t755-unreadable-"));
  const project = join(base, "proj");
  mkdirSync(operatorIngressCacheDir(project), { recursive: true });
  try {
    writeFileSync(join(operatorIngressCacheDir(project), "broken.json"), "{not json", "utf8");
    const result = await revokeOperatorIngressReceipts(project, "msg-broken", {
      reason: "cancelled",
    });
    assert.equal(result.status, "failed");
    assert.equal(result.admissionAuthoritative, true);
    assert.equal(result.cleanupComplete, false);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0]?.stage, "read");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-755 R3: directory enumeration failure is distinguishable from no match", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t755-enumerate-"));
  const project = join(base, "proj");
  mkdirSync(operatorIngressCacheDir(project), { recursive: true });
  try {
    const result = await revokeOperatorIngressReceipts(
      project,
      "msg-enum",
      { reason: "cancelled" },
      {
        ...BASE_DEPS,
        readdir: (async () => {
          throw new Error("EACCES: ingress directory unreadable");
        }) as typeof fsp.readdir,
      },
    );
    assert.equal(result.status, "failed");
    assert.equal(result.admissionAuthoritative, true);
    assert.equal(result.failures[0]?.stage, "enumerate");
    assert.equal(result.failures[0]?.code, "INGRESS_DIRECTORY_UNREADABLE");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-755 R4: a fence that cannot be written is not reported as authoritative revocation", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t755-fencefail-"));
  const project = join(base, "proj");
  mkdirSync(operatorIngressCacheDir(project), { recursive: true });
  try {
    const filePath = seedReceipt(project, {
      ingressId: "ing-fence",
      messageId: "msg-fence",
      text: "must not authorize",
    });
    const result = await revokeOperatorIngressReceipts(
      project,
      "msg-fence",
      { reason: "cancelled" },
      {
        ...BASE_DEPS,
        open: (async () => {
          throw new Error("EPERM: fence directory not writable");
        }) as typeof fsp.open,
      },
    );
    assert.equal(result.admissionAuthoritative, false);
    assert.equal(result.status, "failed");
    assert.equal(result.failures[0]?.stage, "fence");
    const untouched = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    assert.equal(untouched.consumed, false);
    assert.ok(untouched.operator_origin);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-755 R5: failed receipt cleanup is still authoritative at SAIPEN admission", async (t) => {
  if (!existsSync(join(SAIPEN_ROOT, "tools", "saipen_engine", "operator_task.py"))) {
    t.skip("SAIPEN 8.x engine is retired on this host (no tools/saipen_engine)");
    return;
  }
  const base = mkdtempSync(join(tmpdir(), "zcode-t755-locked-"));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  try {
    const filePath = seedReceipt(project, {
      ingressId: "ing-locked",
      messageId: "msg-locked",
      text: "cancelled but locked on disk",
      revisionId: "msg-locked:r1:locked",
    });
    const result = await revokeOperatorIngressReceipts(
      project,
      "msg-locked",
      { reason: "cancelled" },
      {
        ...BASE_DEPS,
        rename: (async (from, to) => {
          if (String(from).includes(`${sep}ingress${sep}`)) {
            throw new Error("EBUSY: receipt reader holds the file");
          }
          return fsp.rename(from, to);
        }) as typeof fsp.rename,
      },
    );
    assert.equal(result.admissionAuthoritative, true, "the fence is written before cleanup");
    assert.equal(result.cleanupComplete, false);
    assert.ok(result.failures.every((failure) => failure.stage !== "fence"));
    assert.ok(existsSync(filePath), "the locked receipt remains on disk");
    assert.deepEqual(
      saipenActiveIds(project),
      [],
      "SAIPEN must not list a fenced receipt even when its JSON is still readable",
    );
    const late = saipenAdmit(project, {
      message_id: "msg-locked",
      delivery_id: "msg-locked",
      request_text: "cancelled but locked on disk",
      request_digest: operatorIngressDigest("cancelled but locked on disk"),
      session_id: "sess-t755",
      revision_id: "msg-locked:r1:locked",
    });
    assert.equal(late.ok, false);
    assert.equal(late.code, "INGRESS_REVOKED");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-755 R6: a concurrent genuine Source consumption is restored, not overwritten", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t755-race-"));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  try {
    const filePath = seedReceipt(project, {
      ingressId: "ing-race",
      messageId: "msg-race",
      text: "admitted while cancel was racing",
    });
    const result = await revokeOperatorIngressReceipts(
      project,
      "msg-race",
      { reason: "cancelled" },
      {
        ...BASE_DEPS,
        rename: (async (from, to) => {
          if (String(from).endsWith(`${sep}ing-race.json`)) {
            const record = JSON.parse(readFileSync(String(from), "utf8")) as Record<
              string,
              unknown
            >;
            record.consumed = true;
            record.consumed_by = "SRC-001";
            writeFileSync(String(from), JSON.stringify(record, null, 2), "utf8");
          }
          return fsp.rename(from, to);
        }) as typeof fsp.rename,
      },
    );
    assert.deepEqual(result.revokedIngressIds, []);
    assert.deepEqual(result.consumedIngressIds, ["ing-race"]);
    assert.equal(result.cleanupComplete, true);
    assert.ok(existsSync(filePath), "a genuinely consumed receipt stays in the active namespace");
    const record = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    assert.equal(record.consumed_by, "SRC-001");
    assert.ok(record.operator_origin, "the Source's authorization is preserved");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("T-755 R7: quarantine strips the sealed origin even after a successful rename", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-t755-quarantine-"));
  const project = join(base, "proj");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  try {
    const filePath = seedReceipt(project, {
      ingressId: "ing-quarantine",
      messageId: "msg-quarantine",
      text: "revoke and preserve evidence without authority",
    });
    const result = await revokeOperatorIngressReceipts(project, "msg-quarantine", {
      reason: "cancelled",
    });
    assert.equal(result.status, "complete");
    assert.equal(existsSync(filePath), false);
    const quarantined = JSON.parse(
      readFileSync(
        join(operatorIngressQuarantineDir(project, "msg-quarantine"), "ing-quarantine.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    assert.equal(quarantined.revoked, true);
    assert.equal(quarantined.consumed_by, "cancelled:msg-quarantine");
    assert.equal("operator_origin" in quarantined, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
