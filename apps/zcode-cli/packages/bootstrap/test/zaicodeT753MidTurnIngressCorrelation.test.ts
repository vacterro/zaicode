import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  operatorTaskCarrierPath,
  operatorTaskDeliveryPath,
  publishOperatorTaskCarrier,
} from "../src/zcode-protocol-v4/commands/operator-task-carrier.js";
import {
  ProviderEntryOrigins,
  projectIncomingMessageEntries,
} from "../../core/src/runtime/helpers/provider-entry-origins.js";

// The project's canonical SAIPEN home is the one its STATE names (V:/.../_SAIPEN).
// A launcher-path SAIPEN_HOME (the scheduled-source install) may lag the engine the
// host actually uses; preferring it here made the correlation test exercise a stale
// adapter. Use the canonical clone when its adapter is present, env only as fallback.
const CANONICAL_SAIPEN_ROOT = resolve(
  "V:/___VAC/__K/__CODE/_AI_STUFF_AGENTIC/_SAIPEN",
);
const SAIPEN_ROOT = existsSync(
  join(CANONICAL_SAIPEN_ROOT, "extensions", "adapters", "zaicode", "saipen-guard.py"),
)
  ? CANONICAL_SAIPEN_ROOT
  : resolve(process.env.SAIPEN_HOME || CANONICAL_SAIPEN_ROOT);
const GUARD_SCRIPT = join(SAIPEN_ROOT, "extensions", "adapters", "zaicode", "saipen-guard.py");
const MSG_A = "Продолжи";
const MSG_B =
  "Там также должен быть и унинсталл их тоже заодно при деинсталляции предусмотрен.";
// The product writes the event as UTF-8 and forces the hook child to decode it
// as UTF-8 (`operator-ingress-process.ts`). These direct spawns must carry the
// same contract, otherwise Python decodes stdin with the Windows locale code
// page and the guard sees mojibake instead of the operator's words.
const HOOK_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };

function initManagedProject(base: string): string {
  const proj = join(base, "managed-proj");
  mkdirSync(proj, { recursive: true });
  execFileSync(
    "python",
    [join(SAIPEN_ROOT, "tools", "saipen.py"), "init", "--project-root", proj, "--json"],
    { windowsHide: true, cwd: proj, encoding: "utf8" },
  );
  // Start one active objective so the project has a controlling source and DOING work
  execFileSync(
    "python",
    [
      join(SAIPEN_ROOT, "tools", "saipen.py"),
      "start",
      "Install helper tools cleanly",
      "--project-root",
      proj,
      "--json",
    ],
    { windowsHide: true, cwd: proj, encoding: "utf8" },
  );
  return proj;
}

test("SAIHANDOFF XXIV: publishOperatorTaskCarrier resolves saipenRoot for managed project and records durable delivery.json", async (t) => {
  if (!existsSync(join(SAIPEN_ROOT, "tools", "saipen.py"))) {
    t.skip("SAIPEN 8.x engine is retired on this host (no tools/saipen.py)");
    return;
  }
  const base = mkdtempSync(join(tmpdir(), "zaicode-xxiv-"));
  try {
    const project = initManagedProject(base);
    // Fake hook that records the exact --saipen-root it received and returns sealed auto_intake
    const fakeHook = join(base, "fake-guard.py");
    const capturePath = join(base, "captured.json");
    writeFileSync(
      fakeHook,
      [
        "import json, sys",
        "args = sys.argv[1:]",
        "payload = json.loads(sys.stdin.read())",
        `open(${JSON.stringify(capturePath)}, 'w', encoding='utf-8').write(json.dumps({'args': args, 'payload': payload}))`,
        "print(json.dumps({",
        "  'ok': True,",
        "  'ingress_id': 'ing-deadbeef01234567',",
        "  'destination_op': 'start',",
        "  'sealed': True,",
        "  'authenticated': True,",
        "  'operator_origin': {'action': 'append'},",
        "  'auto_intake': {",
        "    'ok': True,",
        "    'code': 'APPEND_APPLIED',",
        "    'disposition': 'AMENDED_ACTIVE_OBJECTIVE',",
        "    'receipt': 'SRC-002',",
        "    'source': 'SRC-001',",
        "    'ticket': 'T-1',",
        "    'amended': True,",
        "    'next_action': 'PHASE SCOUT T-1',",
        "  },",
        "}))",
      ].join("\n"),
      "utf8",
    );

    const pub = await publishOperatorTaskCarrier({
      projectPath: project,
      text: MSG_B,
      messageId: "queue_01a24d1e-27a6-71ba-beaa-5ac9e8a5fa36",
      sessionId: "sess_0517938a-cce4-4583-9375-da151a3a2615",
      provenance: { origin: "real_user", humanAuthored: true },
      autoIntake: true,
      midTurn: true,
      env: { ...process.env, SAIPEN_HOME: SAIPEN_ROOT, SAIPEN_INGRESS_HOOK: fakeHook },
    });

    assert.ok(pub, "publication returned");
    assert.equal(readFileSync(pub.path, "utf8"), MSG_B);
    assert.equal(pub.delivery.state, "intake_committed");
    assert.equal(pub.delivery.receipt, "SRC-002");
    assert.equal(pub.delivery.ticket, "T-1");
    assert.equal(pub.delivery.amended, true);
    assert.equal(pub.route, null, "committed machine intake must not ask model to run saipen start");
    assert.ok(existsSync(operatorTaskDeliveryPath(project, "queue_01a24d1e-27a6-71ba-beaa-5ac9e8a5fa36")));

    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
      args: string[];
      payload: { host_ingress: Record<string, unknown> };
    };
    const rootIdx = captured.args.indexOf("--saipen-root");
    assert.ok(rootIdx >= 0, "hook received --saipen-root");
    assert.equal(
      resolve(captured.args[rootIdx + 1]!),
      resolve(SAIPEN_ROOT),
      "managed project must resolve canonical SAIPEN home, not projectPath",
    );
    assert.equal(captured.payload.host_ingress.auto_intake, true);
    assert.equal(captured.payload.host_ingress.mid_turn, true);
    assert.equal(
      captured.payload.host_ingress.delivery_id,
      "queue_01a24d1e-27a6-71ba-beaa-5ac9e8a5fa36",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("SAIHANDOFF XXIV: unsealed registration failure preserves carrier bytes and never exposes bogus saipen start route", async (t) => {
  if (!existsSync(join(SAIPEN_ROOT, "tools", "saipen.py"))) {
    t.skip("SAIPEN 8.x engine is retired on this host (no tools/saipen.py)");
    return;
  }
  const base = mkdtempSync(join(tmpdir(), "zaicode-xxiv-fail-"));
  try {
    const project = initManagedProject(base);
    const fakeHook = join(base, "failing-guard.py");
    writeFileSync(
      fakeHook,
      "import json; print(json.dumps({'ok': True, 'ingress_id': 'ing-unsealed', 'sealed': False, 'authenticated': False, 'seal': {'ok': False, 'stage': 'issue-origin', 'code': 'ORIGIN_SERVICE_UNAVAILABLE', 'category': 'unavailable', 'detail': 'broker offline'}}))\n",
      "utf8",
    );

    const pub = await publishOperatorTaskCarrier({
      projectPath: project,
      text: MSG_B,
      messageId: "queue_unsealed",
      sessionId: "sess_fail",
      provenance: { origin: "real_user", humanAuthored: true },
      autoIntake: true,
      midTurn: true,
      env: { ...process.env, SAIPEN_HOME: SAIPEN_ROOT, SAIPEN_INGRESS_HOOK: fakeHook },
    });

    assert.ok(pub);
    assert.equal(readFileSync(pub.path, "utf8"), MSG_B, "exact bytes preserved on disk");
    assert.equal(pub.delivery.state, "registration_failed");
    assert.equal(pub.route, null, "unsealed delivery must not expose manual saipen start route");

    // Verify provider-entry-origins surfaces truthful PENDING_AUTHORITY without saipen start command
    const projected = projectIncomingMessageEntries(
      [
        {
          message: { role: "user", content: MSG_B },
          metadata: {
            source: "real_user",
            inputPresentation: "user_steer",
            operatorTaskFile: pub.path,
            operatorTaskDelivery: {
              state: "registration_failed",
              disposition: "PENDING_AUTHORITY",
              ingressDetail: "broker offline",
            },
          },
        },
      ],
      new ProviderEntryOrigins(),
    );
    const rendered =
      projected[0]!.kind === "attachment"
        ? projected[0]!.content
        : String(projected[0]!.message.content);
    assert.match(rendered, /PENDING_AUTHORITY/);
    assert.doesNotMatch(rendered, /Register this message with: `saipen start --file/);

    // Verify committed intake surfaces disposition and forbids manual saipen start
    const committedProjected = projectIncomingMessageEntries(
      [
        {
          message: { role: "user", content: MSG_B },
          metadata: {
            source: "real_user",
            inputPresentation: "user_steer",
            operatorTaskFile: operatorTaskCarrierPath(project, "queue_unsealed"),
            operatorTaskDelivery: {
              state: "intake_committed",
              disposition: "AMENDED_ACTIVE_OBJECTIVE",
              receipt: "SRC-002",
              source: "SRC-001",
              ticket: "T-1",
              amended: true,
              nextAction: "PHASE SCOUT T-1",
            },
          },
        },
      ],
      new ProviderEntryOrigins(),
    );
    const committedRendered =
      committedProjected[0]!.kind === "attachment"
        ? committedProjected[0]!.content
        : String(committedProjected[0]!.message.content);
    assert.match(committedRendered, /AMENDED_ACTIVE_OBJECTIVE/);
    assert.match(committedRendered, /SRC-002/);
    assert.match(committedRendered, /Do NOT run manual `saipen start`/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("SAIHANDOFF XXIV: real saipen-guard.py admits Продолжи as destination_op=continue, never start", async () => {
  if (!existsSync(GUARD_SCRIPT)) return;
  const base = mkdtempSync(join(tmpdir(), "zaicode-xxiv-guard-"));
  try {
    const project = initManagedProject(base);
    const event = {
      event: "before_tool",
      host: "zaicode",
      cwd: project,
      tool_name: "read",
      tool_input: {},
      session_id: "sess_0517938a-cce4-4583-9375-da151a3a2615",
      host_ingress: {
        message_id: "turn_c26fa88d-0250-46ec-b075-d15c1ecc1063",
        delivery_id: "turn_c26fa88d-0250-46ec-b075-d15c1ecc1063",
        request_text: MSG_A,
        request_digest: "8999e252b0c9a5ced740737245fa5082ad6b0c5a0d74a602421619474ea9e5dd",
        session_id: "sess_0517938a-cce4-4583-9375-da151a3a2615",
      },
    };
    const stdout = execFileSync(
      "python",
      [GUARD_SCRIPT, "--host", "zaicode", "--saipen-root", SAIPEN_ROOT],
      { windowsHide: true, cwd: project, input: JSON.stringify(event), encoding: "utf8", env: HOOK_ENV },
    );
    const answer = JSON.parse(stdout.trim()) as Record<string, unknown>;
    assert.equal(answer.ok, true);
    assert.equal(answer.destination_op, "continue", JSON.stringify(answer));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("SAIHANDOFF XXVII §8: two consecutive operator messages keep their own ingress identity", async () => {
  if (!existsSync(GUARD_SCRIPT)) return;
  const base = mkdtempSync(join(tmpdir(), "zaicode-xxvii-guard-"));
  try {
    const project = initManagedProject(base);
    const session = "sess_t765_correlation";
    const run = (messageId: string, text: string) => {
      const digest = createHash("sha256")
        .update(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim(), "utf8")
        .digest("hex");
      const event = {
        event: "before_tool",
        host: "zaicode",
        cwd: project,
        tool_name: "read",
        tool_input: {},
        session_id: session,
        host_ingress: {
          message_id: messageId,
          delivery_id: messageId,
          request_text: text,
          request_digest: digest,
          session_id: session,
        },
      };
      const stdout = execFileSync(
        "python",
        [GUARD_SCRIPT, "--host", "zaicode", "--saipen-root", SAIPEN_ROOT],
        { windowsHide: true, cwd: project, input: JSON.stringify(event), encoding: "utf8", env: HOOK_ENV },
      );
      return { digest, answer: JSON.parse(stdout.trim()) as Record<string, unknown> };
    };

    const first = run("turn_t765_a", MSG_A);
    assert.equal(first.answer.ok, true, JSON.stringify(first.answer));
    assert.equal(first.answer.destination_op, "continue", JSON.stringify(first.answer));

    // The additional requirement arrives as its OWN message while the first
    // ingress is pending. It must be compared against its own bytes, never the
    // first message's digest (the 2026-12-06 six-minute mismatch loop).
    const second = run("turn_t765_b", MSG_B);
    assert.equal(second.answer.ok, true, `second ingress refused: ${JSON.stringify(second.answer)}`);
    assert.doesNotMatch(
      JSON.stringify(second.answer),
      new RegExp(first.digest),
      "the second message was compared against the first message's digest",
    );
    if (typeof second.answer.ingress_id === "string" && typeof first.answer.ingress_id === "string") {
      assert.notEqual(second.answer.ingress_id, first.answer.ingress_id);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
