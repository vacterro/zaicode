import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

/**
 * T-749 / MODE2-38: the actual SAIPEN engine's side of the contract.
 *
 * These cases run `tools.saipen_engine.operator_task.witness` from the project's
 * own SAIPEN home (or `SAIPEN_HOME`) against synthetic ingress records, so the
 * Host's carrier design is proven against the real engine semantics rather than
 * a JavaScript re-implementation. No broker is needed: the cases that require a
 * sealed origin are covered by the packaged acceptance and T-415's broker
 * fixture.
 */

function resolveSaipenHome(): string | null {
  const declared = process.env.SAIPEN_HOME?.trim();
  if (declared && existsSync(join(declared, "tools", "saipen_engine", "operator_task.py"))) {
    return declared;
  }
  // zcode/apps/zcode-cli/packages/bootstrap/test -> workspace root
  const workspace = resolve(import.meta.dirname, "../../../../../..");
  const candidate = join(workspace, "_SAIPEN");
  return existsSync(join(candidate, "tools", "saipen_engine", "operator_task.py")) ? candidate : null;
}

function python(): string {
  return process.env.SAIPEN_PYTHON?.trim() || "python";
}

const saipenHome = resolveSaipenHome();
const skip = saipenHome === null ? "SAIPEN home unavailable" : false;

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function digest(text: string): string {
  return createHash("sha256").update(normalize(text), "utf8").digest("hex");
}

function witness(input: { root: string; carrier: string; text: string; hostSession?: string }): Record<string, unknown> {
  const script = [
    "import json, os, sys",
    "from tools.saipen_engine.operator_task import witness",
    "root = os.environ['T749_ROOT']",
    "text = os.environ['T749_TEXT']",
    "env = {}",
    "if os.environ.get('T749_CARRIER'): env['SAIPEN_TASK_FILE'] = os.environ['T749_CARRIER']",
    "if os.environ.get('T749_SESSION'): env['SAIPEN_HOST_SESSION'] = os.environ['T749_SESSION']",
    "print(json.dumps(witness(text, env=env, root=root)))",
  ].join("\n");
  const stdout = execFileSync(python(), ["-c", script], {
    windowsHide: true,
    cwd: saipenHome!,
    env: {
      ...process.env,
      PYTHONPATH: saipenHome!,
      T749_ROOT: input.root,
      T749_TEXT: input.text,
      ...(input.carrier ? { T749_CARRIER: input.carrier } : {}),
      ...(input.hostSession ? { T749_SESSION: input.hostSession } : {}),
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function withProject(fn: (ctx: { root: string; carrier: string; text: string }) => void): void {
  const root = mkdtempSync(join(tmpdir(), "zcode-t749-engine-"));
  try {
    mkdirSync(join(root, ".saipen", "cache", "ingress"), { recursive: true });
    const carrier = join(root, "operator-task.txt");
    const text = "• Сделай AltToSpace плагин\n\nДефолт Alt.\nНапиши плагин и закинь в plugins.";
    writeFileSync(carrier, normalize(text), "utf8");
    fn({ root, carrier, text });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("T-749 I02/I03/I05: the engine matches the Host carrier byte-for-byte", { skip }, () => {
  withProject(({ root, carrier, text }) => {
    const match = witness({ root, carrier, text });
    assert.equal(match.witness, "model_supplied", "integrity alone is not operator origin");
    assert.equal(match.carrier_integrity, "MATCHED");
    assert.equal(match.compared_digest, digest(text));
  });
});

test("T-749 I17/I20: a paraphrase is refused with a RUNNABLE file route, never a dead end", { skip }, () => {
  withProject(({ root, carrier, text }) => {
    const refusal = witness({ root, carrier, text: "Add an AltToSpace plugin to Cinema 4D" });
    assert.equal(refusal.code, "INGRESS_TASK_MISMATCH");
    assert.equal(refusal.declared_digest, digest(text));
    assert.notEqual(refusal.supplied_digest, refusal.declared_digest);
    assert.equal(refusal.canonical_next_command, `saipen start --file "${carrier}"`);
    assert.equal(refusal.operator_text_reachable, true);
  });
});

test("T-749 I19: a previous task's ingress cannot bind a newer message when the newer carrier is on record", { skip }, () => {
  withProject(({ root, carrier, text }) => {
    const oldDigest = "76ab5a3f0962afef376b43c538bcaa178bb8e8bc8ff78f7d2cc0f3a84a730784";
    // The incident's stale start ingress: different bytes, no reachable file.
    writeFileSync(
      join(root, ".saipen", "cache", "ingress", "ing-old.json"),
      JSON.stringify({
        ingress_id: "ing-old",
        message_id: "turn_26529634",
        request_digest: oldDigest,
        file_path: null,
        file_digest: null,
        session_id: "sess_t749",
        destination_op: "start",
        consumed: false,
        created_at: "2026-12-06T14:28:20Z",
      }),
      "utf8",
    );
    // The Host's carrier-backed ingress for THIS message (no broker origin in
    // this fixture, so it is unsealed; the route is what this case proves).
    writeFileSync(
      join(root, ".saipen", "cache", "ingress", "ing-new.json"),
      JSON.stringify({
        ingress_id: "ing-new",
        message_id: "queue_01a24bd1",
        request_digest: digest(text),
        file_path: carrier,
        file_digest: digest(text),
        session_id: "sess_t749",
        destination_op: "start",
        consumed: false,
        created_at: "2026-12-06T19:00:00Z",
      }),
      "utf8",
    );

    const paraphrase = witness({ root, text: "paraphrased newer task", hostSession: "sess_t749" });
    assert.equal(paraphrase.code, "INGRESS_TASK_MISMATCH");
    assert.equal(typeof paraphrase.canonical_next_command, "string");
    assert.equal(paraphrase.operator_text_reachable, true, "the refusal names the NEWEST reachable carrier");
    assert.equal(paraphrase.declared_digest, digest(text), "the newer message owns the route, not the stale task");

    // The exact bytes then match their own record (consuming the unsealed one).
    const newMatch = witness({ root, text, hostSession: "sess_t749" });
    assert.notEqual(newMatch.code, "INGRESS_TASK_MISMATCH", "the newer message's own bytes match");
    assert.equal(newMatch.carrier_integrity, "MATCHED");
  });
});

test("T-749 I21: a carrier modified after sealing never yields operator authority", { skip }, () => {
  withProject(({ root, carrier, text }) => {
    const sealedDigest = digest(text);
    writeFileSync(
      join(root, ".saipen", "cache", "ingress", "ing-sealed.json"),
      JSON.stringify({
        ingress_id: "ing-sealed",
        message_id: "queue_01a24bd1",
        request_digest: sealedDigest,
        file_path: carrier,
        file_digest: sealedDigest,
        session_id: "sess_t749",
        destination_op: "start",
        consumed: false,
        created_at: "2026-12-06T19:00:00Z",
      }),
      "utf8",
    );
    writeFileSync(carrier, "a model rewrote the carrier", "utf8");
    const result = witness({
      root,
      text: readFileSync(carrier, "utf8"),
      hostSession: "sess_t749",
    });
    assert.equal(result.code, "INGRESS_TASK_MISMATCH", "modified bytes cannot present the sealed digest");
    assert.equal(result.witness, undefined);
  });
});
