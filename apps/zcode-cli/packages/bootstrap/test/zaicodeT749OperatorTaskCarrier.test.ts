import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isRuntimeGeneratedGoalContinuationText,
  normalizeOperatorTaskText,
  operatorTaskCarrierRelativePath,
  operatorTaskStartRoute,
} from "@zcode/shared";
import { buildOperatorIngressEnvelope } from "../src/zcode-protocol-v4/commands/operator-ingress.js";
import {
  operatorTaskCarrierPath,
  publishOperatorTaskCarrier,
  removeOperatorTaskCarrier,
} from "../src/zcode-protocol-v4/commands/operator-task-carrier.js";

/**
 * T-749 / MODE2-38: the Host-owned original-payload transport.
 *
 * The 2026-12-06 incident: the original mid-turn message (digest f1e5722c) was
 * never reachable; the engine compared against a runtime goal-continuation
 * ingress (76ab5a3f) and the agent brute-forced text variants. These cases pin
 * exact bytes, per-message identity, edit/cancel semantics, and the refusal to
 * seal runtime-generated text.
 */

const OPERATOR = { origin: "real_user", humanAuthored: true } as const;
const sha = (text: string) =>
  createHash("sha256").update(normalizeOperatorTaskText(text), "utf8").digest("hex");

async function withProject(fn: (ctx: { dir: string; project: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "zcode-t749-carrier-"));
  const project = join(dir, "project");
  await mkdir(join(project, ".saipen"), { recursive: true });
  try {
    await fn({ dir, project });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test("T-749 I02/I03/I04: a real operator message gets exact bytes at a deterministic path", async () => {
  await withProject(async ({ project }) => {
    const text =
      "• Нужно сделать плагин-хук — «AltToSpace», как в Houdini.\n\n" +
      "Дефолт Alt.\nНапиши плагин и закинь его в plugins для проверки.";
    const published = await publishOperatorTaskCarrier({
      projectPath: project,
      text,
      messageId: "admission-42",
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    assert.ok(published, "a real operator submission is published");
    const expectedPath = operatorTaskCarrierPath(project, "admission-42");
    assert.equal(published.path, expectedPath);
    assert.equal(published.digest, sha(text));
    const onDisk = await readFile(expectedPath, "utf8");
    assert.equal(onDisk, normalizeOperatorTaskText(text), "bytes are preserved verbatim");
    const expectedRoute = operatorTaskStartRoute(expectedPath);
    assert.match(String(expectedRoute), /^saipen start --file ".+operator-task\.txt"$/);
    assert.equal(published.ingress?.sealed === true, false, "no broker in this fixture: unsealed is honest");
    assert.equal(published.route, null, "unsealed carrier must not advertise a manual start route");

    // When a broker seals the ingress without autoIntake commitment, the exact route is exposed.
    const sealedHook = join(project, "sealed-only-guard.py");
    writeFileSync(
      sealedHook,
      "import json; print(json.dumps({'ok': True, 'ingress_id': 'ing-sealed-42', 'destination_op': 'start', 'sealed': True, 'authenticated': True}))\n",
      "utf8",
    );
    const sealed = await publishOperatorTaskCarrier({
      projectPath: project,
      text,
      messageId: "admission-42-sealed",
      sessionId: "sess_t749",
      provenance: OPERATOR,
      env: { ...process.env, SAIPEN_INGRESS_HOOK: sealedHook },
    });
    assert.ok(sealed);
    assert.equal(
      sealed.route,
      operatorTaskStartRoute(sealed.path),
      "sealed uncommitted carrier exposes the engine's supported --file route",
    );
  });
});

test("T-749 I05/I06: CRLF and shell metacharacters normalize exactly; unsafe paths get no route", async () => {
  await withProject(async ({ project }) => {
    const text = "  line one\r\nline two\r\n\r\n\"quoted\" $HOME `cmd` %TEMP%  ";
    const published = await publishOperatorTaskCarrier({
      projectPath: project,
      text,
      messageId: "msg-with spaces/slash",
      sessionId: null,
      provenance: OPERATOR,
    });
    assert.ok(published);
    const onDisk = await readFile(published.path, "utf8");
    assert.equal(onDisk, "line one\nline two\n\n\"quoted\" $HOME `cmd` %TEMP%");
    assert.equal(published.digest, sha(text));
    assert.ok(operatorTaskStartRoute(published.path), "the PROJECT path is quote-safe even when the text is not");
    assert.equal(published.route, null, "unsealed fixture does not expose a manual start route");
    assert.equal(operatorTaskStartRoute(`${project}/a$b.txt`), null, "shell expansion is never routed");
    assert.equal(operatorTaskStartRoute(`${project}/a%TEMP%.txt`), null);
    assert.equal(operatorTaskStartRoute(`${project}/dir\\`), null, "trailing backslash is unsafe");
  });
});

test("T-749 I07: a long multiline task is carried whole", async () => {
  await withProject(async ({ project }) => {
    const text = Array.from({ length: 4000 }, (_, i) => `требование ${i}: сохранить «данные»`).join("\r\n");
    const published = await publishOperatorTaskCarrier({
      projectPath: project,
      text,
      messageId: "long-1",
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    assert.ok(published);
    const info = await stat(published.path);
    assert.ok(info.size > 100_000, "the full task is on disk");
    assert.equal(await readFile(published.path, "utf8"), normalizeOperatorTaskText(text));
  });
});

test("T-749 I18/I22: runtime-generated goal text and non-operator provenance are never published or sealed", async () => {
  await withProject(async ({ project }) => {
    const goalWrapper = [
      "<system-reminder>",
      "Continue working toward the active session goal.",
      "",
      "<untrusted_objective>",
      "cc all",
      "</untrusted_objective>",
      "</system-reminder>",
    ].join("\n");
    assert.equal(isRuntimeGeneratedGoalContinuationText(goalWrapper), true);

    const runtime = await publishOperatorTaskCarrier({
      projectPath: project,
      text: goalWrapper,
      messageId: "turn_26529634",
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    assert.equal(runtime, null, "a goal continuation is not an operator submission");
    assert.equal(
      existsSync(operatorTaskCarrierPath(project, "turn_26529634")),
      false,
      "nothing is written for runtime text",
    );

    const model = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "model paraphrase of the operator task",
      messageId: "model-1",
      sessionId: "sess_t749",
      provenance: { origin: "agent_runtime", humanAuthored: false },
    });
    assert.equal(model, null, "a model-originated text never gets a carrier or seal");

    const undeclared = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "unknown origin",
      messageId: "unknown-1",
      sessionId: "sess_t749",
    });
    assert.equal(undeclared, null, "missing provenance fails closed");
  });
});

test("T-749 I01/I09: projects without SAIPEN memory are untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-t749-nosaipen-"));
  try {
    const published = await publishOperatorTaskCarrier({
      projectPath: dir,
      text: "ordinary project task",
      messageId: "m1",
      sessionId: "s",
      provenance: OPERATOR,
    });
    assert.equal(published, null);
    assert.equal(existsSync(join(dir, ".saipen")), false);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("T-749 I12/I13: edit replaces the same message's bytes; duplicates are idempotent", async () => {
  await withProject(async ({ project }) => {
    const messageId = "queue_01a24bd1";
    const first = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "original requirement",
      messageId,
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    const duplicate = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "original requirement",
      messageId,
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    assert.ok(first && duplicate);
    assert.equal(first.path, duplicate.path, "one message owns one path");
    assert.equal(first.digest, duplicate.digest);

    const edited = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "edited requirement: keep the GUI, default Alt",
      messageId,
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    assert.ok(edited);
    assert.equal(edited.path, first.path, "the route stays stable across revisions");
    assert.notEqual(edited.digest, first.digest, "the revision has its own digest");
    assert.equal(
      await readFile(edited.path, "utf8"),
      "edited requirement: keep the GUI, default Alt",
    );

    // A stale revision cannot claim the new bytes.
    assert.equal(
      buildOperatorIngressEnvelope({
        text: "original requirement",
        messageId,
        sessionId: "sess_t749",
        carrierPath: edited.path,
      }).request_digest,
      first.digest,
    );
  });
});

test("T-749 I11: cancelling removes the carrier", async () => {
  await withProject(async ({ project }) => {
    const published = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "cancel me",
      messageId: "cancel-1",
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    assert.ok(published && existsSync(published.path));
    await removeOperatorTaskCarrier(project, "cancel-1");
    assert.equal(existsSync(published.path), false);
  });
});

test("T-749: the ingress envelope names the carrier so a refusal can route", () => {
  const envelope = buildOperatorIngressEnvelope({
    text: "Задача\r\nс переносом",
    messageId: "queue_x",
    sessionId: "sess_t749",
    carrierPath: "V:\\project\\.saipen\\cache\\operator-task\\queue_x\\operator-task.txt",
  });
  assert.equal(envelope.file_path, "V:\\project\\.saipen\\cache\\operator-task\\queue_x\\operator-task.txt");
  assert.equal(envelope.request_digest, sha("Задача\r\nс переносом"));
});

test("T-749 I21: a carrier modified after creation no longer matches the sealed digest", async () => {
  await withProject(async ({ project }) => {
    const text = "the operator's exact task";
    const published = await publishOperatorTaskCarrier({
      projectPath: project,
      text,
      messageId: "tamper-1",
      sessionId: "sess_t749",
      provenance: OPERATOR,
    });
    assert.ok(published);
    writeFileSync(published.path, "a model rewrote this file", "utf8");
    const envelope = buildOperatorIngressEnvelope({
      text: readFileSync(published.path, "utf8"),
      messageId: "tamper-1",
      sessionId: "sess_t749",
    });
    assert.notEqual(
      envelope.request_digest,
      published.digest,
      "modified bytes can never present the sealed digest",
    );
  });
});
