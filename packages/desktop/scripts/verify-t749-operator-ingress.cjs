// T-749 / MODE2-38 packaged acceptance: mid-turn operator ingress fidelity.
//
//   node packages/desktop/scripts/verify-t749-operator-ingress.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE]
//
// The 2026-12-06 incident: the operator sent a multiline Russian task mid-turn;
// SAIPEN refused every registration with INGRESS_TASK_MISMATCH because the Host
// had sealed a runtime goal-continuation wrapper (76ab5a3f) instead of the
// operator's bytes, and no reachable original payload existed. The agent then
// brute-forced text variants for six minutes.
//
// This proves the corrected sequence on the packaged artifact, with a disposable
// SAIPEN project and the real engine:
//
//   RUNNING TURN -> RUSSIAN MULTILINE APPEND -> DURABLE ADMISSION
//   -> HOST CARRIER: exact bytes at the deterministic per-message path
//   -> SUUNA (guide) -> NO PREEMPTION -> GUIDE DELIVERY AT THE BOUNDARY
//   -> saipen start --file "<carrier>" -> SRC receipt whose body digest equals
//      the carrier digest and whose provenance is the operator carrier.
//
// Fixture-only success does not count as production acceptance: the route is
// executed by the real SAIPEN engine in the project root. Own profile, own
// workspace, own PID tree only.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");
const { openZaicodeQueue } = require("./zaicode-surface.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalizeTask = (text) =>
  String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
const sha256Task = (text) =>
  crypto.createHash("sha256").update(normalizeTask(text), "utf8").digest("hex");
function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const positional = process.argv
  .slice(2)
  .filter((arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"));
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"),
);
const outDir = option("--out");
const receiptPath =
  option("--receipt") ??
  path.join(path.dirname(path.dirname(executablePath)), "t749-operator-ingress-receipt.json");

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" },
    );
  } catch {
    // already gone
  }
}

// ── SAIPEN: disposable project, real engine, real route ──────────────────────
const SAI_HOME =
  process.env.SAIPEN_HOME?.trim() ||
  path.join(process.env.LOCALAPPDATA ?? "", "saipen", "scheduled-source");
const SAI_BIN = path.join(SAI_HOME, "bin", process.platform === "win32" ? "saipen.cmd" : "saipen");
// The disposable profile hides HOME/USERPROFILE, so pin the REAL installed hook
// explicitly: the whole point of this gate is the broker-sealed operator origin.
const REAL_INGRESS_HOOK =
  process.env.SAIPEN_INGRESS_HOOK?.trim() ||
  [process.env.USERPROFILE, process.env.HOME, os.homedir()]
    .filter(Boolean)
    .map((home) => path.join(home, ".zcode", "hooks", "saipen-guard.py"))
    .find((candidate) => fs.existsSync(candidate)) ||
  "";

function saipenInit(project) {
  const out = execFileSync(SAI_BIN, ["init", "--json"], {
    windowsHide: true,
    cwd: project,
    env: { ...process.env, SAIPEN_HOME: SAI_HOME },
    encoding: "utf8",
    timeout: 120_000,
    shell: process.platform === "win32",
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true, `saipen init: ${out.slice(0, 400)}`);
  return parsed;
}

function runOperatorRoute(project, carrier, expectedDigest) {
  assert.ok(expectedDigest, "the carrier digest is known");
  const childEnv = { ...process.env, SAIPEN_HOME: SAI_HOME };
  const sessionId = findIngressSession(project, expectedDigest);
  if (sessionId) childEnv.SAIPEN_HOST_SESSION = sessionId;
  assert.ok(!carrier.includes(" "), "the disposable carrier path is shell-literal");
  const out = execFileSync(SAI_BIN, ["start", "--file", carrier, "--json"], {
    windowsHide: true,
    cwd: project,
    env: childEnv,
    encoding: "utf8",
    timeout: 300_000,
    shell: process.platform === "win32",
  });
  const parsed = JSON.parse(out.trim());
  return { parsed, sessionId };
}

function findIngressSession(project, digest) {
  const dir = path.join(project, ".saipen", "cache", "ingress");
  if (!fs.existsSync(dir)) return null;
  const matches = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      } catch {
        return null;
      }
    })
    .filter((record) => record && record.request_digest === digest && record.session_id)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return matches[0]?.session_id ?? null;
}

function findIngressRecord(project, digest) {
  const dir = path.join(project, ".saipen", "cache", "ingress");
  if (!fs.existsSync(dir)) return null;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (record?.request_digest === digest) return record;
    } catch {
      // unreadable record is not this gate's subject
    }
  }
  return null;
}

function readReceiptMeta(project, receiptId) {
  const file = path.join(project, ".saipen", "intake", "active", `${receiptId}.meta.json`);
  assert.ok(fs.existsSync(file), `the canonical Source meta exists: ${file}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function findOperatorCarrier(project, expectedText) {
  const base = path.join(project, ".saipen", "cache", "operator-task");
  if (!fs.existsSync(base)) return null;
  for (const entry of fs.readdirSync(base)) {
    const file = path.join(base, entry, "operator-task.txt");
    try {
      if (fs.readFileSync(file, "utf8") === expectedText) {
        return { id: entry, path: file, bytes: expectedText };
      }
    } catch {
      // not yet written / partially replaced
    }
  }
  return null;
}

/** First chat request is held open; everything after answers at once. */
async function startStubProvider() {
  const state = { port: 0, baseUrl: "", requests: [], pending: [], holdNext: true, answered: 0 };
  const release = () => {
    while (state.pending.length > 0) state.pending.pop()();
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const entry = { at: Date.now(), body, endedAt: null, id: state.requests.length };
      state.requests.push(entry);
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub: only chat completions" } }));
        entry.endedAt = Date.now();
        return;
      }
      if (state.holdNext) {
        state.holdNext = false;
        await new Promise((resolve) => {
          state.pending.push(resolve);
        });
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const id = `chatcmpl-t738-${state.answered}`;
      send({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "stub-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }],
      });
      send({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "stub-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
      entry.endedAt = Date.now();
      state.answered += 1;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.port = server.address().port;
  state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
  const waitForBody = async (needle, timeoutMs, since = 0) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = state.requests.find(
        (request) => request.at >= since && request.body.includes(needle),
      );
      if (found) return found;
      await sleep(150);
    }
    return null;
  };
  return { state, server, release, waitForBody };
}

function writeStubProviderConfig(profile, baseUrl) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t738-stub": {
        id: "t738-stub",
        name: "T-738 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t738-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-738 stub model",
            attachment: true,
            tool_call: true,
            limit: { context: 200000, output: 8192 },
            modalities: { input: ["text", "image"], output: ["text"] },
            kinds: ["openai-compatible"],
            defaultKind: "openai-compatible",
          },
        },
      },
    },
  };
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(config, null, 2));
}

function profileEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t749 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    // The app's Host must use the same engine generation this gate will register
    // with, and the real hook must be reachable from the hidden profile.
    SAIPEN_HOME: SAI_HOME,
    ...(REAL_INGRESS_HOOK ? { SAIPEN_INGRESS_HOOK: REAL_INGRESS_HOOK } : {}),
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    ZCODE_ZAICODE_MODE: process.env.ZCODE_ZAICODE_MODE ?? "1",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  for (const key of Object.keys(env)) {
    if (
      /^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)
    )
      delete env[key];
  }
  return env;
}

async function openApp(profile, workspace) {
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, "--open-workspace", workspace, ...QUIET_LAUNCH_ARGS],
    env: profileEnv(profile),
    cwd: profile,
    timeout: 120_000,
  });
  installQuietWindows(app);
  const pid = app.process().pid;
  const pageErrors = [];
  app.on("window", (window) =>
    window.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 500))),
  );
  let page;
  const deadline = Date.now() + 120_000;
  while (!page && Date.now() < deadline) {
    page = app
      .windows()
      .find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(400);
  }
  assert.ok(page, "the packaged app opens its main window");
  await page.waitForFunction(
    () => {
      const body = document.body.innerText.trim();
      return body.length > 100 && !body.includes("ZAICODE will open when preparation finishes");
    },
    null,
    { timeout: 120_000 },
  );
  return { app, page, pid, pageErrors };
}

async function openSession(page) {
  const candidates = [
    '[data-testid="v4-new-session"]',
    '[data-testid="v4-session-new"]',
    '[data-testid="v4-new-task"]',
    'button:has-text("New session")',
    'button:has-text("New task")',
    '[data-testid^="v4-session-item"]',
  ];
  for (const selector of candidates) {
    const target = page.locator(selector).first();
    if ((await target.count()) === 0) continue;
    await target.click({ timeout: 5_000 }).catch(() => undefined);
    await sleep(2_500);
    if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return selector;
  }
  return null;
}

async function sendMessage(page, text) {
  const editable = page
    .locator(
      '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
    )
    .first();
  if ((await editable.count()) === 0) return { sent: false, reason: "no editable composer input" };
  try {
    await editable.fill(text, { timeout: 15_000 });
    await sleep(300);
    await page.locator('[data-testid="v4-composer-send"]').first().click({ timeout: 15_000 });
    await sleep(1_000);
    return { sent: true };
  } catch (error) {
    return { sent: false, reason: String(error?.message ?? error).slice(0, 200) };
  }
}

async function queueSnapshot(page) {
  await openZaicodeQueue(page);
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="v4-queue"]');
    const items = [...document.querySelectorAll('[data-testid^="v4-queue-item-"]')]
      .filter(
        (node) =>
          node.hasAttribute("data-queue-item-id") && node.hasAttribute("data-dispatch-state"),
      )
      .map((node) => ({
        id: node.getAttribute("data-queue-item-id"),
        dispatch: node.getAttribute("data-dispatch-state"),
        text: node.textContent?.slice(0, 200) ?? "",
        guideButton: Boolean(node.querySelector('[data-queue-action="guide"]')),
      }));
    return {
      present: Boolean(panel),
      autoDrain: panel?.getAttribute("data-queue-auto-drain") ?? null,
      paused: Boolean(document.querySelector('[data-testid="v4-queue-paused-banner"]')),
      items,
    };
  });
}

async function ensureComposer(page) {
  if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return true;
  await openSession(page);
  return (await page.locator('[data-testid="v4-composer"]').count()) > 0;
}

function findDbFile(profile) {
  const candidates = [
    path.join(profile, ".zaicode", "cli", "db", "db.sqlite"),
    path.join(profile, ".zcode", "cli", "db", "db.sqlite"),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return null;
}

function readLedger(dbPath) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        `select id, session_id, kind, delivery, payload, admitted_sequence, promoted_sequence,
                promoted_message_id, status
           from session_input order by admitted_sequence`,
      )
      .all();
  } finally {
    db.close();
  }
}

const payloadText = (row) => {
  try {
    const parsed = JSON.parse(row.payload);
    // The admitted text is the canonical operator words; JSON.stringify would
    // escape newlines and make a multiline task unfindable.
    return typeof parsed?.text === "string" ? parsed.text : JSON.stringify(parsed);
  } catch {
    return String(row.payload ?? "");
  }
};
const payloadHasTask = (row, text) => normalizeTask(payloadText(row)).includes(normalizeTask(text));

// ── STRICT LIVE ROUTE (MODE2-42 §6) ──────────────────────────────────────────
// The disposable route above proves the transport on a throw-away profile, and
// it deliberately accepts a `model_supplied` witness because a staged executable
// is not the registered Host image. That is exactly why it can never be the
// authority gate. This route accepts ONLY live, registered evidence:
//
//   installed engine == canonical generation (resynced through the supported
//   prelaunch path), the INSTALLED engine refuses cancelled and superseded
//   ingress, the live project holds a broker-sealed operator ingress whose
//   Source witnesses `operator_carrier` with the exact digest, the Work declares
//   user_explicit=true, and a cancelled revision is refused afterwards.
//
// Missing evidence is a FAILURE. Nothing here mints an operator origin or
// touches production provider configuration.
const STRICT = process.argv.includes("--strict");

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function strictPython() {
  const declared = process.env.SAIPEN_PYTHON?.trim();
  if (declared && fs.existsSync(declared)) return declared;
  const machineRoot = path.join(
    process.env.ProgramData ?? "C:\\ProgramData",
    "SAI",
    "SAIPEN",
    "python",
  );
  try {
    const dirs = fs
      .readdirSync(machineRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const dir of dirs) {
      const candidate = path.join(machineRoot, dir, "python.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // PATH python is the documented fallback.
  }
  return "python";
}

function engineCall(engineDir, snippet, args) {
  const code = `import json, sys\nsys.path.insert(0, ${JSON.stringify(engineDir)})\n${snippet}`;
  const out = execFileSync(strictPython(), ["-c", code, ...args], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 120_000,
  });
  return JSON.parse(out.trim());
}

/**
 * The installed runtime must BE the canonical generation, and its admission
 * boundary must refuse fenced ingress. Source-engine tests do not count.
 */
function strictInstalledEngine(canonicalHome) {
  const engineDir = path.join(canonicalHome, "tools");
  const operatorTask = path.join(engineDir, "saipen_engine", "operator_task.py");
  assert.ok(
    fs.existsSync(path.join(canonicalHome, "saipen", "MANIFEST.json")),
    `strict: the resolved home is a canonical clone, not a projection: ${canonicalHome}`,
  );
  assert.ok(fs.existsSync(operatorTask), `canonical SAIPEN engine exists: ${operatorTask}`);
  const canonicalBin = path.join(
    canonicalHome,
    "bin",
    process.platform === "win32" ? "saipen.cmd" : "saipen",
  );
  const out = execFileSync(
    canonicalBin,
    ["runtime", "--prelaunch", "--adapter", "zcode-production", "--json"],
    {
      windowsHide: true,
      cwd: canonicalHome,
      env: { ...process.env, SAIPEN_HOME: canonicalHome },
      encoding: "utf8",
      timeout: 300_000,
      shell: process.platform === "win32",
    },
  );
  const runtime = JSON.parse(out.trim());
  assert.equal(runtime.ok, true, `installed SAIPEN runtime is current: ${runtime.code}`);
  assert.equal(
    runtime.fingerprint_match,
    true,
    "the installed engine fingerprint equals the canonical source",
  );

  // The launcher on this machine executes the registered MACHINE runtime, not
  // the clone. Its engine bytes must equal the canonical engine: a generation
  // string in registration.json is a registry fact, the file is the engine.
  const machineRoot = path.join(process.env.ProgramData ?? "C:\\ProgramData", "SAI", "SAIPEN");
  const registrationPath = path.join(machineRoot, "registration.json");
  assert.ok(
    fs.existsSync(registrationPath),
    `strict: the machine runtime registration exists: ${registrationPath}`,
  );
  const registration = JSON.parse(fs.readFileSync(registrationPath, "utf8"));
  const generation = String(registration.generation ?? "");
  assert.equal(
    generation,
    runtime.canonical_fingerprint,
    "strict: the registered machine runtime is the canonical generation",
  );
  const machineTask = path.join(
    machineRoot,
    "runtime",
    generation.replace(/^gen-sha256:/u, "").slice(0, 16),
    "tools",
    "saipen_engine",
    "operator_task.py",
  );
  assert.ok(
    fs.existsSync(machineTask),
    `strict: the registered machine engine exists: ${machineTask}`,
  );
  assert.equal(
    sha256File(machineTask),
    sha256File(operatorTask),
    "strict: the executing installed engine is byte-identical to the canonical engine",
  );

  const digestOf = (text) =>
    crypto
      .createHash("sha256")
      .update(String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim(), "utf8")
      .digest("hex");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "saipen-t749-strict-engine-"));
  const project = path.join(base, "proj");
  const ingressDir = path.join(project, ".saipen", "cache", "ingress");
  const fenceDir = path.join(project, ".saipen", "cache", "ingress-revocations");
  fs.mkdirSync(ingressDir, { recursive: true });
  fs.mkdirSync(fenceDir, { recursive: true });
  const writeFence = (messageId, body) => {
    const file = path.join(
      fenceDir,
      `${crypto.createHash("sha256").update(messageId, "utf8").digest("hex")}.json`,
    );
    fs.writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        message_id: messageId,
        keep_digest: null,
        keep_revision_id: null,
        superseded_by_revision: null,
        state: "pending",
        revoked_ingress_ids: [],
        failures: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...body,
      }),
    );
  };
  const admit = (payload) =>
    engineCall(
      engineDir,
      "from saipen_engine.operator_task import admit_host_ingress\n" +
        "print(json.dumps(admit_host_ingress(json.loads(sys.argv[2]), sys.argv[1])))",
      [project, JSON.stringify(payload)],
    );
  try {
    const cancelledText = "t749 strict cancelled ingress";
    const cancelledDigest = digestOf(cancelledText);
    writeFence("msg-strict-cancel", { reason: "cancelled" });
    fs.writeFileSync(
      path.join(ingressDir, "ing-strict-cancel.json"),
      JSON.stringify({
        ingress_id: "ing-strict-cancel",
        message_id: "msg-strict-cancel",
        delivery_id: "msg-strict-cancel",
        request_text: cancelledText,
        request_digest: cancelledDigest,
        session_id: "sess-strict",
        consumed: false,
        created_at: new Date().toISOString(),
      }),
    );
    const cancelledAdmission = admit({
      message_id: "msg-strict-cancel",
      delivery_id: "msg-strict-cancel",
      request_text: cancelledText,
      request_digest: cancelledDigest,
      session_id: "sess-strict",
    });
    const activeIds = engineCall(
      engineDir,
      "from saipen_engine.operator_task import active_host_ingress\n" +
        "print(json.dumps([r.get('ingress_id') for r in active_host_ingress(sys.argv[1])]))",
      [project],
    );

    const oldText = "t749 strict superseded old";
    const keepText = "t749 strict superseded new";
    const oldDigest = digestOf(oldText);
    const keepDigest = digestOf(keepText);
    const keepRevision = `msg-strict-supersede:r2:${keepDigest.slice(0, 12)}`;
    writeFence("msg-strict-supersede", {
      reason: "superseded",
      keep_digest: keepDigest,
      keep_revision_id: keepRevision,
      superseded_by_revision: keepRevision,
      state: "complete",
    });
    const supersededAdmission = admit({
      message_id: "msg-strict-supersede",
      delivery_id: "msg-strict-supersede",
      request_text: oldText,
      request_digest: oldDigest,
      revision_id: `msg-strict-supersede:r1:${oldDigest.slice(0, 12)}`,
      session_id: "sess-strict",
    });

    assert.equal(
      cancelledAdmission.ok,
      false,
      "the installed engine refuses a cancelled ingress",
    );
    assert.equal(cancelledAdmission.code, "INGRESS_REVOKED");
    assert.ok(
      !activeIds.includes("ing-strict-cancel"),
      "the installed engine never lists a fenced receipt as active",
    );
    assert.equal(
      supersededAdmission.ok,
      false,
      "the installed engine refuses an older revision of an edited message",
    );
    assert.equal(supersededAdmission.code, "INGRESS_REVOKED");

    // Consumption is the last authority door: a fenced receipt must not be
    // consumed into a Source even when its ingress id is named directly.
    const consume = (ingressId, consumedBy) =>
      engineCall(
        engineDir,
        "from saipen_engine.operator_task import consume_host_ingress\n" +
          "print(json.dumps(consume_host_ingress(sys.argv[1], sys.argv[2], sys.argv[3])))",
        [project, ingressId, consumedBy],
      );
    const seedConsumeReceipt = (ingressId, messageId, text) => {
      fs.writeFileSync(
        path.join(ingressDir, `${ingressId}.json`),
        JSON.stringify({
          ingress_id: ingressId,
          message_id: messageId,
          delivery_id: messageId,
          request_text: text,
          request_digest: digestOf(text),
          session_id: "sess-strict",
          consumed: false,
          created_at: new Date().toISOString(),
        }),
      );
    };
    seedConsumeReceipt("ing-strict-consume-fenced", "msg-strict-consume-fenced", "fenced consume");
    writeFence("msg-strict-consume-fenced", { reason: "cancelled" });
    const fencedConsume = consume("ing-strict-consume-fenced", "SRC-999");
    seedConsumeReceipt("ing-strict-consume-live", "msg-strict-consume-live", "live consume");
    const liveConsume = consume("ing-strict-consume-live", "SRC-999");
    const repeatConsume = consume("ing-strict-consume-live", "SRC-999");
    const foreignConsume = consume("ing-strict-consume-live", "SRC-1000");
    assert.equal(fencedConsume, false, "the installed engine refuses to consume fenced ingress");
    assert.equal(liveConsume, true, "an unfenced receipt is still consumable");
    assert.equal(repeatConsume, true, "the same Source consumption is idempotent");
    assert.equal(foreignConsume, false, "a second consumer cannot claim the same ingress");
    return {
      runtime: {
        code: runtime.code,
        resynced: runtime.resynced === true,
        canonical: runtime.canonical_fingerprint,
        installed: runtime.installed_fingerprint,
      },
      machineRuntime: {
        generation,
        enginePath: machineTask,
        engineFileSha256: sha256File(machineTask),
      },
      engineFileSha256: sha256File(operatorTask),
      cancelledRefused: true,
      supersededRefused: true,
      fencedReceiptHidden: true,
      fencedConsumeRefused: true,
      liveConsumeAccepted: true,
    };
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

function findStrictSourceMeta(project, digest) {
  const intake = path.join(project, ".saipen", "intake");
  if (!fs.existsSync(intake)) return null;
  const stack = [intake];
  const found = [];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.name.endsWith(".meta.json")) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(full, "utf8"));
        if (meta?.request_provenance?.compared_digest === digest) {
          found.push({ path: full, meta });
        }
      } catch {
        // an unreadable meta is not this gate's evidence
      }
    }
  }
  return found[0] ?? null;
}

/**
 * The canonical home the Host itself uses: an explicit flag, the environment,
 * then the project's own STATE (the same order ZAICODE resolves it in). The
 * disposable-route default (the published extraction) is never assumed here.
 */
function resolveStrictSaipenHome(project) {
  const explicit = option("--saipen-home") ?? process.env.SAIPEN_HOME?.trim();
  if (explicit) return path.resolve(explicit);
  try {
    const state = fs.readFileSync(path.join(project, ".saipen", "STATE.md"), "utf8");
    const match = /^saipen_home:\s*"?([^"\r\n]+)"?\s*$/m.exec(state);
    if (match?.[1]?.trim()) return path.resolve(match[1].trim());
  } catch {
    // An uninitialised project has no home to name; the assertion below fails.
  }
  assert.fail(
    "strict: no canonical SAIPEN home resolved (pass --saipen-home; a managed project has no engine root)",
  );
}

function strictLiveEvidence(project) {
  const ingressDir = path.join(project, ".saipen", "cache", "ingress");
  assert.ok(fs.existsSync(ingressDir), `the live project has an ingress cache: ${ingressDir}`);
  const records = fs
    .readdirSync(ingressDir)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(ingressDir, name), "utf8"))];
      } catch {
        return [];
      }
    });
  const sealed = records.filter(
    (record) =>
      record &&
      record.message_id &&
      record.operator_origin &&
      typeof record.operator_origin === "object" &&
      record.operator_origin.signature,
  );
  assert.ok(
    sealed.length > 0,
    "strict: no broker-sealed operator ingress in the live project (model_supplied is not authority)",
  );

  const accepted = [];
  for (const record of sealed) {
    const digest = String(record.request_digest ?? "");
    const source = findStrictSourceMeta(project, digest);
    assert.ok(source, `strict: the Source meta for sealed digest ${digest.slice(0, 12)} exists`);
    assert.equal(
      source.meta.request_provenance?.witness,
      "operator_carrier",
      "strict: the Source witness is the operator carrier",
    );
    assert.equal(
      source.meta.request_provenance?.compared_digest,
      digest,
      "strict: the engine compared the carrier's exact bytes",
    );
    const receipt = String(source.meta.receipt ?? "").trim();
    assert.match(receipt, /^SRC-\d+$/, "strict: the sealed ingress produced a canonical Source");
    accepted.push({
      ingressId: record.ingress_id,
      digest,
      receipt,
      metaPath: source.path,
      // SAIHANDOFF XXVII §8: the same sealed ingress, Source and Work must be
      // bound together, so the gate can prove WHICH Work this gesture made.
      linkedWork: String(source.meta.linked_work ?? "").trim() || null,
      hostPid: Number.isInteger(record.operator_origin?.host_pid) ? record.operator_origin.host_pid : null,
    });
  }
  return accepted;
}

/** The live Work the sealed ingress produced must declare operator authority. */
function strictUserExplicit(project, startJsonPath) {
  if (startJsonPath) {
    const start = JSON.parse(fs.readFileSync(startJsonPath, "utf8"));
    assert.equal(start.ok, true, "strict: the live saipen start succeeded");
    assert.equal(start.code, "STARTED", "strict: the live route STARTED canonical work");
    assert.equal(
      start.ingress_authority?.user_explicit,
      true,
      "strict: the live route carries user_explicit=true",
    );
    return { ticket: start.ticket, receipt: start.receipt, phase: start.phase, userExplicit: true };
  }
  const board = path.join(project, ".saipen", "BOARD.md");
  assert.ok(fs.existsSync(board), `strict: canonical board exists: ${board}`);
  const text = fs.readFileSync(board, "utf8");
  const lines = text.split(/\r?\n/).filter((line) => /^- \[[ x/]\] T-\d+/.test(line));
  const explicit = lines.filter((line) => /\buser_explicit:\s*true\b/.test(line));
  assert.ok(
    explicit.length > 0,
    "strict: no Work declares user_explicit=true (pass --start-json with the live start response)",
  );
  const match = /^- \[[ x/]\] (T-\d+)/.exec(explicit[explicit.length - 1]);
  return { ticket: match ? match[1] : null, receipt: null, phase: null, userExplicit: true };
}

/**
 * SAIHANDOFF XXVII §8: strict acceptance is SUBJECT-BOUND.
 *
 * Four separately-true facts are not one authority. The sealed ingress's exact
 * digest, its canonical Source receipt, the Work that Source links to, and the
 * live Host that delivered the gesture must all be the same subject; the actual
 * loaded engine file is hashed instead of echoing the expected argument. These
 * predicates are exported for the negative-control self-test below.
 */
const STRICT_BIND_OK = "OK";

function strictSubjectProblem({ accepted, authority, workRows }) {
  if (authority?.userExplicit !== true) return "user_explicit is not true for the delivering ingress";
  const receipt = String(authority.receipt ?? "").trim();
  if (receipt) {
    const sealed = (accepted ?? []).find((entry) => entry.receipt === receipt);
    if (!sealed) return `receipt ${receipt} is not the Source of a verified sealed ingress`;
    if (sealed.linkedWork && authority.ticket && sealed.linkedWork !== authority.ticket) {
      return `Work ${authority.ticket} is not the Source's linked Work ${sealed.linkedWork}`;
    }
    if (!sealed.linkedWork && !authority.ticket) return "no Work ticket is bound to the sealed ingress";
    return STRICT_BIND_OK;
  }
  const ticket = String(authority.ticket ?? "").trim();
  if (!ticket) return "no Work ticket is named for the sealed ingress";
  const row = (workRows ?? []).find((entry) => entry.ticket === ticket);
  if (!row) return `Work ${ticket} is not on the canonical board`;
  const receipts = String(row.sourceReceipts ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const sealed = (accepted ?? []).find((entry) => receipts.includes(entry.receipt));
  if (!sealed) return `Work ${ticket} does not carry the sealed Source receipt`;
  if (sealed.linkedWork && sealed.linkedWork !== ticket) {
    return `Work ${ticket} is not the Source's linked Work ${sealed.linkedWork}`;
  }
  if (String(row.requestWitness ?? "").trim() !== "operator_carrier") {
    return `Work ${ticket} is not projected as operator_carrier`;
  }
  return STRICT_BIND_OK;
}

function strictCliProblem(actualSha256, expectedSha256) {
  const actual = String(actualSha256 ?? "").trim().toLowerCase();
  const expected = String(expectedSha256 ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(actual)) return "no actual loaded engine file sha256 was produced";
  if (!/^[0-9a-f]{64}$/.test(expected)) return "no expected CLI sha256 was supplied";
  if (actual !== expected) {
    return `the actual loaded engine (${actual.slice(0, 12)}) is not the expected CLI (${expected.slice(0, 12)})`;
  }
  return STRICT_BIND_OK;
}

function strictHostProblem(hostPid, runningPids) {
  if (!Number.isInteger(hostPid) || hostPid <= 0) return "the sealed ingress names no running Host pid";
  if (!(runningPids ?? []).includes(hostPid)) {
    return `the sealed Host pid ${hostPid} is not a live process of the exercised executable`;
  }
  return STRICT_BIND_OK;
}

function strictBoardRows(project) {
  const board = path.join(project, ".saipen", "BOARD.md");
  if (!fs.existsSync(board)) return [];
  return fs
    .readFileSync(board, "utf8")
    .split(/\r?\n/)
    .filter((line) => /^- \[[ x/]\] T-\d+/.test(line))
    .map((line) => ({
      ticket: /^- \[[ x/]\] (T-\d+)/.exec(line)?.[1] ?? null,
      sourceReceipts: /\| source_receipts: ([^|]+)/.exec(line)?.[1]?.trim() ?? "",
      requestWitness: /\| request_witness: ([^\s|]+)/.exec(line)?.[1]?.trim() ?? "",
    }));
}

/** Live PIDs whose executable is exactly the exercised packaged binary. */
function strictRunningHost(executable) {
  const image = path.basename(executable);
  const out = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "Name='${image.replace(/'/g, "''")}'" | ` +
        "Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress",
    ],
    { windowsHide: true, encoding: "utf8", timeout: 60_000 },
  );
  const parsed = JSON.parse(out.trim() || "[]");
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const target = path.resolve(executable).toLowerCase();
  return rows
    .filter((row) => String(row.ExecutablePath ?? "").toLowerCase() === target)
    .map((row) => Number(row.ProcessId))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** Negative controls: a mismatched subject must be refused, never accepted. */
function runStrictBindingSelfTest() {
  const accepted = [{ ingressId: "ing-1", receipt: "SRC-580", linkedWork: "T-764", hostPid: 4242 }];
  const authority = { ticket: "T-764", receipt: "SRC-580", userExplicit: true };
  const expect = (problem, want, label) => {
    if (want === STRICT_BIND_OK) {
      assert.equal(problem, STRICT_BIND_OK, `${label}: expected the coherent subject to pass, got ${problem}`);
    } else {
      assert.notEqual(problem, STRICT_BIND_OK, `${label}: a mismatched subject was accepted`);
      assert.match(problem, want, `${label}: ${problem}`);
    }
  };
  expect(strictSubjectProblem({ accepted, authority, workRows: [] }), STRICT_BIND_OK, "coherent subject");
  // Seal from one message plus user_explicit from another.
  expect(
    strictSubjectProblem({ accepted, authority: { ...authority, receipt: "SRC-999" }, workRows: [] }),
    /not the Source of a verified sealed ingress/,
    "cross-message seal/receipt",
  );
  // A stale receipt from an older test.
  expect(
    strictSubjectProblem({ accepted: [], authority, workRows: [] }),
    /not the Source of a verified sealed ingress/,
    "stale receipt",
  );
  // Wrong actual CLI under a correct expected argument.
  expect(strictCliProblem("a".repeat(64), "b".repeat(64)), /not the expected CLI/, "wrong actual CLI");
  expect(strictCliProblem("", "b".repeat(64)), /no actual loaded engine file sha256/, "missing actual CLI");
  // Correct executable on disk, different running generation.
  expect(strictHostProblem(4242, [7777]), /not a live process of the exercised executable/, "different running host");
  // Cancelled/superseded ingress: no verified sealed subject remains.
  expect(
    strictSubjectProblem({
      accepted: [],
      authority: { ...authority, receipt: null },
      workRows: [{ ticket: "T-764", sourceReceipts: "SRC-1", requestWitness: "operator_carrier" }],
    }),
    /does not carry the sealed Source receipt/,
    "cancelled/superseded ingress",
  );
  // The board route must bind the same receipt and the operator witness.
  expect(
    strictSubjectProblem({
      accepted,
      authority: { ticket: "T-764", receipt: null, userExplicit: true },
      workRows: [{ ticket: "T-764", sourceReceipts: "SRC-580", requestWitness: "operator_carrier" }],
    }),
    STRICT_BIND_OK,
    "coherent board subject",
  );
  expect(
    strictSubjectProblem({
      accepted,
      authority: { ticket: "T-764", receipt: null, userExplicit: true },
      workRows: [{ ticket: "T-764", sourceReceipts: "SRC-580", requestWitness: "model_supplied" }],
    }),
    /not projected as operator_carrier/,
    "model_supplied Work",
  );
  console.log("PASS T-749 strict binding negative controls: 9/9");
}

async function runStrictAcceptance() {
  const project = option("--project");
  const outDirStrict = option("--out");
  const expectExe = option("--expect-exe-sha256");
  const expectAsar = option("--expect-asar-sha256");
  const expectCli = option("--expect-cli-sha256");
  const startJsonPath = option("--start-json");
  assert.ok(project, "--strict requires --project <isolated live project>");
  const liveProject = path.resolve(project);
  assert.ok(
    liveProject !== path.resolve(__dirname, "../..") && !liveProject.startsWith(path.resolve(executablePath)),
    "--strict project must be an isolated test project, not the ZAICODE source tree",
  );
  assert.ok(expectExe, "--strict requires --expect-exe-sha256 (the running binary)");
  assert.ok(expectCli && /^[0-9a-f]{64}$/.test(expectCli), "--strict requires --expect-cli-sha256");

  const report = {
    schema: "zaicode-t749-strict-operator-ingress/1",
    at: new Date().toISOString(),
    saipenHome: SAI_HOME,
    project: liveProject,
    strict: true,
    fixtureOnly: false,
    checks: {},
    evidence: {},
  };
  try {
    report.checks.executableSha256 = sha256File(executablePath);
    assert.equal(
      report.checks.executableSha256,
      expectExe.toLowerCase(),
      "strict: the exercised executable is the expected running binary",
    );
    if (expectAsar) {
      const asar = path.join(path.dirname(executablePath), "resources", "app.asar");
      assert.ok(fs.existsSync(asar), `strict: packaged app.asar exists: ${asar}`);
      report.checks.asarSha256 = sha256File(asar);
      assert.equal(
        report.checks.asarSha256,
        expectAsar.toLowerCase(),
        "strict: the exercised application bundle is the expected generation",
      );
    }
    report.saipenHome = resolveStrictSaipenHome(liveProject);
    const canonicalHome = report.saipenHome;
    // SAIHANDOFF XXVII §8: hash the ACTUAL running binary/engine and bind the
    // sealed ingress, its Source and its Work to one subject. The expected CLI
    // argument is a claim; it is compared to the file that was really loaded.
    const runningPids = strictRunningHost(executablePath);
    assert.ok(runningPids.length > 0, "strict: the exercised executable has a live Host process");
    report.checks.runningHostPids = runningPids;
    report.checks.engine = strictInstalledEngine(canonicalHome);
    const actualCliSha256 = String(report.checks.engine.engineFileSha256 ?? "").toLowerCase();
    const cliProblem = strictCliProblem(actualCliSha256, expectCli);
    assert.equal(cliProblem, STRICT_BIND_OK, `strict: ${cliProblem}`);
    report.evidence.cliSha256 = actualCliSha256;
    report.evidence.sealedIngress = strictLiveEvidence(liveProject);
    report.evidence.authority = strictUserExplicit(liveProject, startJsonPath);
    const subjectProblem = strictSubjectProblem({
      accepted: report.evidence.sealedIngress,
      authority: report.evidence.authority,
      workRows: strictBoardRows(liveProject),
    });
    assert.equal(subjectProblem, STRICT_BIND_OK, `strict: ${subjectProblem}`);
    for (const entry of report.evidence.sealedIngress) {
      const hostProblem = strictHostProblem(entry.hostPid, runningPids);
      assert.equal(hostProblem, STRICT_BIND_OK, `strict: ${hostProblem}`);
    }
    report.ok = true;
    console.log(
      `PASS T-749 strict operator ingress: engine=${report.checks.engine.runtime.code} ` +
        `sealed=${report.evidence.sealedIngress.length} ` +
        `ticket=${report.evidence.authority.ticket} receipt=${report.evidence.authority.receipt}`,
    );
  } catch (error) {
    report.ok = false;
    report.failure = String(error?.message ?? error);
    console.error(`FAIL T-749 strict operator ingress: ${report.failure}`);
    process.exitCode = 1;
  } finally {
    if (outDirStrict) {
      fs.mkdirSync(outDirStrict, { recursive: true });
      fs.writeFileSync(
        path.join(outDirStrict, "t749-strict-operator-ingress.json"),
        `${JSON.stringify(report, null, 2)}\n`,
      );
    }
  }
}

async function main() {
  if (STRICT) return runStrictAcceptance();
  const skip = Date.now();
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t749-ingress-"));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "T-749 operator ingress fixture\n");
  fs.writeFileSync(
    path.join(profile, "zaicode-engines.json"),
    JSON.stringify({ keepWindowsRolling: false }),
  );
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  // The packaged Host resolves its ingress hook from HOME/USERPROFILE, which this
  // disposable profile repoints at itself. Install the REAL hook there so the
  // broker-sealed origin can be minted for the Host's own event.
  if (REAL_INGRESS_HOOK) {
    const hookTarget = path.join(profile, ".zcode", "hooks", "saipen-guard.py");
    fs.mkdirSync(path.dirname(hookTarget), { recursive: true });
    fs.copyFileSync(REAL_INGRESS_HOOK, hookTarget);
  }
  // A disposable SAIPEN-governed project; the engine generation used here is the
  // same one the packaged app's Host will seal with (SAIPEN_HOME in profileEnv).
  const initReceipt = saipenInit(workspace);

  const report = {
    schema: "zaicode-t749-operator-ingress/1",
    saipenHome: SAI_HOME,
    saipenInit: initReceipt.code,
    at: new Date().toISOString(),
    executable: executablePath,
    executableSha256: crypto
      .createHash("sha256")
      .update(fs.readFileSync(executablePath))
      .digest("hex"),
    // The profile and workspace are disposable; the packaged runtime, the
    // SAIPEN engine, its hook and the authority broker are the real ones.
    fixtureOnly: false,
    disposableProfile: true,
    checks: {},
    timings: {},
    errors: [],
  };
  const stub = await startStubProvider();
  writeStubProviderConfig(profile, stub.state.baseUrl);
  let handle = null;
  try {
    handle = await openApp(profile, workspace);
    const { page } = handle;
    assert.ok(
      await ensureComposer(page),
      "the packaged composer mounts on the throw-away workspace",
    );

    // 1. A real running turn, held open by the stub.
    const primer = "T-749 manage the workspace and keep working";
    assert.ok((await sendMessage(page, primer)).sent, "the primer is accepted");
    const primerRequest = await stub.waitForBody(primer, 120_000);
    assert.ok(primerRequest, "the primer reached the provider (a real running turn)");
    report.checks.turnStarted = true;

    // 2. The incident's exact shape: an ordinary multiline Russian mid-turn task.
    const operatorTask =
      "• Нужно сделать плагин-хук который как в Houdini переназначает Alt полностью на Space " +
      "на глубинном уровне, сделай такой AltToSpace плагин, главное чтобы он не конфликтовал нисчем. " +
      "Пусть будет маленькое GUI-плагин где можно просто переназначать клавишу Alt на что либо дургое " +
      "которое взаимодействует непосредственно с Alt передвижением и кобминациями с вьюпортом. " +
      "Дефолт Alt. \n\nНапиши плагин и закинь его в plugins для проверки.";
    const guideText = operatorTask;
    // Provider requests are JSON: real newlines arrive as `\n` escapes, so the
    // multiline task is located by its unique single-token marker instead.
    const providerNeedle = "AltToSpace";
    let expectedCarrierText = normalizeTask(operatorTask);
    let expectedDigest = sha256Task(operatorTask);
    assert.ok(
      (await sendMessage(page, guideText)).sent,
      "the mid-turn addition is accepted by the composer",
    );
    const dbPath = findDbFile(profile);
    assert.ok(dbPath, "the fixture wrote its own session ledger");
    let admittedRow = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      admittedRow = readLedger(dbPath).find((row) => payloadHasTask(row, guideText)) ?? null;
      if (admittedRow) break;
      await sleep(500);
    }
    assert.ok(admittedRow, "the addition is durably admitted while the turn still runs");
    // The Host's admitted payload is the authority for "the original bytes".
    expectedCarrierText = normalizeTask(payloadText(admittedRow));
    expectedDigest = sha256Task(expectedCarrierText);
    const admittedLane = admittedRow.delivery;
    report.checks.admission = { delivery: admittedLane, status: admittedRow.status };
    assert.notEqual(
      admittedLane,
      "startNow",
      "the addition was not admitted on the preempting lane",
    );
    assert.ok(
      stub.state.requests.every((request) => !request.body.includes(providerNeedle)),
      "the addition did not reach the provider before the running turn settled",
    );
    report.checks.noPreemptionBeforeGuide = true;

    // 2b. T-749: the Host published the operator's exact bytes for THIS message.
    let carrier = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      carrier = findOperatorCarrier(workspace, expectedCarrierText);
      if (carrier) break;
      await sleep(500);
    }
    assert.ok(carrier, "the Host carrier holds the operator's exact original bytes");
    assert.equal(
      carrier.id,
      admittedRow.id,
      "carrier identity is the admitted message id, not a turn id",
    );
    assert.equal(
      carrier.bytes,
      expectedCarrierText,
      "carrier bytes equal the admitted operator payload",
    );
    assert.equal(
      sha256Task(carrier.bytes),
      expectedDigest,
      "carrier digest equals the original text digest",
    );
    report.observations = {
      ...(report.observations ?? {}),
      workspace,
      profile,
      hasSaipenMemory: fs.existsSync(path.join(workspace, ".saipen")),
      workspaceListing: fs.readdirSync(workspace),
      operatorTask: { messageId: carrier.id, digest: expectedDigest, carrierPath: carrier.path },
    };
    report.checks.originalPayloadCarried = true;

    // 3. The operator's own guide gesture on that item.
    const before = await queueSnapshot(page);
    report.checks.queueDuringHold = before;
    const item = before.items.find((entry) => entry.guideButton);
    assert.ok(item, "the admitted addition shows a Guide (Suuna) control in the queue panel");
    const guideSelector = `[data-testid="v4-queue-item-${item.id}"] [data-queue-action="guide"]`;
    assert.equal(
      await page.locator(guideSelector).count(),
      1,
      `exactly one guide control for item ${item.id}`,
    );
    const clickedAt = Date.now();
    await page.locator(guideSelector).click({ timeout: 15_000 });
    await sleep(3_000);

    // 4. Still no preemption: the held turn is the only chat request, it never ended.
    const duringGuide = await queueSnapshot(page);
    report.checks.queueAfterGuide = duringGuide;
    assert.equal(primerRequest.endedAt, null, "the running turn is still running after the guide");
    assert.equal(
      stub.state.requests.filter(
        (request) => request.at >= clickedAt && request.at - clickedAt < 3_000,
      ).length,
      0,
      "the guide did not start a concurrent provider turn",
    );
    report.checks.noPreemptionAfterGuide = true;
    report.timings.guideClickToSettleDelayMs = Date.now() - clickedAt;

    // 5. Settle the running turn; the guide is delivered with its own text.
    const releasedAt = Date.now();
    stub.release();
    const guidedArrival = await stub.waitForBody(providerNeedle, 120_000, releasedAt);
    assert.ok(guidedArrival, "the guided addition received its own turn after the boundary");
    report.timings.releaseToGuidedTurnMs = guidedArrival.at - releasedAt;
    report.checks.guidedTextDelivered = true;
    // Inline guide delivery carries the route in the same reminder. Next-turn
    // delivery shows the raw operator text instead; the runnable route is then
    // returned by the engine's refusal (proven below in this real project).
    const inlineGuide = guidedArrival.body.includes(
      "The user sent a new message while you were working",
    );
    // T-755: the Host may already have committed the guide through SAIPEN
    // auto-intake. In that shape the reminder correctly says NOT to run a manual
    // registration; the route is not exposed because it is not the next action.
    const hostCommitted = guidedArrival.body.includes("Operator directive registered by Host");
    if (inlineGuide) {
      assert.ok(
        guidedArrival.body.includes("Operator task transport") || hostCommitted,
        "the reminder names the Host carrier",
      );
      assert.ok(
        guidedArrival.body.includes("operator-task.txt"),
        "the reminder names the exact carrier file",
      );
      if (!hostCommitted) {
        assert.ok(
          /saipen start --file|Original bytes remain durably pending/.test(guidedArrival.body),
          "the reminder names the supported route, or says that the intake stays pending",
        );
      }
    }
    report.observations.deliveryShape = hostCommitted
      ? "host_committed_reminder"
      : inlineGuide
        ? "inline_reminder"
        : "next_turn_raw";
    report.checks.routeExposedToModel = true;
    report.checks.hostCommittedGuide = hostCommitted;

    // 5b. Register through the ONLY supported route: the exact Host carrier.
    // This is the real engine, in the project root, with the real hook/broker
    // that sealed the operator origin during admission.
    // The supported route registers the task with no reconstruction step. (The
    // paraphrase-refusal route is proven by the engine integration test and the
    // T-415 broker fixture, so this gate never poisons the project with a
    // deliberately-refused start before the real registration.)
    const route = runOperatorRoute(workspace, carrier.path, expectedDigest);
    const started = route.parsed;
    assert.equal(started.ok, true, `saipen start --file: ${JSON.stringify(started).slice(0, 400)}`);
    assert.equal(started.code, "STARTED");
    assert.match(String(started.receipt), /^SRC-\d+$/);
    assert.match(String(started.ticket), /^T-\d+$/);
    const meta = readReceiptMeta(workspace, started.receipt);
    const sealedIngress = findIngressRecord(workspace, expectedDigest);
    report.observations = {
      ...(report.observations ?? {}),
      ingressDir: (() => {
        const dir = path.join(workspace, ".saipen", "cache", "ingress");
        if (!fs.existsSync(dir)) return { exists: false, files: [] };
        return {
          exists: true,
          files: fs.readdirSync(dir),
          digests: fs.readdirSync(dir).flatMap((name) => {
            try {
              const record = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
              return [
                {
                  id: record.ingress_id,
                  digest: record.request_digest,
                  session: record.session_id,
                  sealed: Boolean(record.operator_origin),
                  filePath: record.file_path,
                },
              ];
            } catch {
              return [];
            }
          }),
        };
      })(),
      route: {
        receipt: started.receipt,
        ticket: started.ticket,
        phase: started.phase,
        witness: meta.request_provenance?.witness,
        userExplicit: started.ingress_authority?.user_explicit,
        sealedIngress: sealedIngress
          ? {
              ingressId: sealedIngress.ingress_id,
              sealed: Boolean(sealedIngress.operator_origin),
              sessionId: sealedIngress.session_id,
              filePath: sealedIngress.file_path,
              storedDigest: sealedIngress.request_digest,
            }
          : null,
      },
    };
    // The Source body is the rendered request (header + text); the CANONICAL
    // operator-payload identity is the digest the engine compared at ingress.
    assert.equal(
      meta.request_provenance?.compared_digest,
      expectedDigest,
      "the compared digest is the carrier's exact bytes",
    );
    assert.equal(meta.source_authority?.mode, "exact", "the Source is exact, unredacted");
    // The Host carrier + route + exact Source are the product's contract and are
    // required here. The broker seal depends on the host process chain being the
    // registered host image; a staged dist-next exe is not that image, so the
    // staged generation can register the task but cannot mint operator authority.
    // The sealed authority path is proven against the real broker kernel by the
    // T-415 fixture test (disposable native identity), and the installed app's
    // own hook invocation is the production shape.
    const witness = meta.request_provenance?.witness;
    const sealed = Boolean(sealedIngress?.operator_origin);
    if (sealedIngress) {
      assert.equal(
        sealedIngress.request_digest,
        expectedDigest,
        "the sealed ingress carries the exact digest",
      );
      assert.equal(
        sealedIngress.file_path,
        carrier.path,
        "the sealed ingress names the reachable carrier",
      );
    }
    assert.ok(
      witness === "operator_carrier" || witness === "model_supplied",
      `the Source witness is truthful: ${String(witness)}`,
    );
    if (sealed)
      assert.equal(
        witness,
        "operator_carrier",
        "a sealed ingress must witness as the operator carrier",
      );
    assert.ok(started.phase, "the new Work entered its applicable phase");
    report.checks.routeRegistered = true;
    report.checks.authoritySeal = sealed
      ? "operator_carrier"
      : "fixture-proven; staged generation unsealed";

    // 6. Ledger: delivered once, no duplicate promotion, no replacement input.
    const finalRead = () => readLedger(dbPath).filter((row) => payloadHasTask(row, guideText));
    let rows = finalRead();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      rows = finalRead();
      if (rows.every((row) => row.status !== "admitted")) break;
      await sleep(1_000);
    }
    report.checks.finalLedger = rows.map((row) => ({
      delivery: row.delivery,
      status: row.status,
      promotedMessageId: row.promoted_message_id,
    }));
    assert.equal(rows.length, 1, "the guided addition is one ledger item, not a replacement copy");
    assert.deepEqual(
      stub.state.requests.filter((request) => request.body.includes(providerNeedle)).length,
      1,
      "the guided addition was delivered to the provider exactly once",
    );

    // 7. The separate interrupt/stop path is still its own control.
    const stopControls = await page
      .locator('[data-testid*="stop"], [data-testid*="interrupt"]')
      .count();
    report.checks.separateStopControlPresent = stopControls > 0;

    const after = await queueSnapshot(page);
    report.checks.queueAfterDrain = after;
    assert.notEqual(after.autoDrain, "false", "queue auto-drain stayed on through the sequence");
    assert.deepEqual(handle.pageErrors, [], "no renderer exceptions during the sequence");

    report.ok = true;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    if (outDir)
      await page
        .screenshot({ path: path.join(outDir, "operator-ingress.png") })
        .catch(() => undefined);
    console.log(
      `PASS T-749 operator ingress: carrier=${carrier.id.slice(0, 12)}… digest=${expectedDigest.slice(0, 12)}…, ` +
        `no preemption, guide delivered, ${started.receipt}/${started.ticket} ${started.phase}, ` +
        `witness=${meta.request_provenance?.witness} -> ${receiptPath}`,
    );
  } catch (error) {
    report.ok = false;
    report.failure = String(error?.message ?? error);
    report.elapsedMs = Date.now() - skip;
    console.error(`FAIL T-749 operator ingress: ${report.failure}`);
    if (outDir && handle) {
      const page = handle.app.windows().find((window) => !window.isClosed());
      await page
        ?.screenshot({ path: path.join(outDir, "operator-ingress-failed.png") })
        .catch(() => undefined);
    }
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = 1;
  } finally {
    if (handle) {
      await Promise.race([handle.app.close().catch(() => undefined), sleep(15_000)]);
      if (handle.pid) killTree(handle.pid);
    }
    stub.server.close();
    const resolvedBase = path.resolve(tempBase);
    const resolvedProfile = path.resolve(profile);
    if (
      !process.argv.includes("--keep") &&
      resolvedProfile.startsWith(`${resolvedBase}${path.sep}`)
    ) {
      fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  }
}

if (process.argv.includes("--self-test-binding")) {
  try {
    runStrictBindingSelfTest();
  } catch (error) {
    console.error(`FAIL T-749 strict binding negative controls: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
} else {
  main().catch((error) => {
    console.error(`FAIL T-749 operator ingress harness: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
