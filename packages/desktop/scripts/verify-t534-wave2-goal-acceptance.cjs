#!/usr/bin/env node
// T-534 Wave 2 deterministic packaged end-to-end goal acceptance fixture
// (SRC-377 Wave 2 / SRC-381).
//
//   node packages/desktop/scripts/verify-t534-wave2-goal-acceptance.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--report FILE]
//
// The PRIMARY invariant this gate proves on the packaged artifact:
//
//   completed goal generation + no new human authorization = zero automatic
//   execution for that generation.
//
// Scenario, end to end on the artifact named on the command line (a real finite
// goal, no paid provider):
//
//   1. a human `/goal cc all` creates durable goal generation A (active);
//   2. while A's model turn is still held open, an AUTOMATIC `/goal`
//      (`auto-goal:` command id, agent_runtime provenance) is admitted against
//      A and queued -- the admission ledger records binding A/active;
//   3. a transient Host failure for that session is reported through the real
//      preload bridge while the goal is UNFINISHED, so the durable retry episode
//      is `scheduled` and an early claim is refused NOT_DUE (AutoRetry stays
//      armed for unfinished work);
//   4. the held turn is released, the deterministic SAIPEN board verifier
//      settles A complete with only the fixture's own fixed completions;
//   5. the queued automatic goal is promoted and must be refused at the durable
//      boundary with `guard.goalGenerationTerminal`; generation A's row stays
//      byte-identical, the queue item stays queued, and ZERO further model
//      requests are dispatched;
//   6. the stale Host retry episode is settled terminal by the documented
//      bridge call the AutoRetry tail makes, then claimed: refused
//      `RETRY_EPISODE_TERMINAL`, still with zero dispatch;
//   7. a NEW transient failure for the still-unfinished human generation B is
//      scheduled and becomes claimable once its deadline passes: unfinished
//      work still retries (negative control for the fence's over-blocking).
//
// Determinism: the only reachable provider is a loopback OpenAI-SSE fixture this
// script owns. It holds every pre-release request open until the script releases
// the gate and answers each request with the same fixed "ack" completion. The
// goal's own verdict comes from a seeded throw-away SAIPEN memory (a clear board
// plus idle state), which is exactly what the PRODUCT's SAIPEN goal verifier
// reads; the fixture only serves model turns, and it never invents a verdict.
// What is simulated, and what is not, is recorded in the receipt.
//
// Never touches the operator's profile or the installed runtime: own throw-away
// profile, own data dir, own workspace, no focus stealing (quiet-electron.cjs),
// and it kills only the process tree it started (by PID). Lane C (real OS focus,
// minimize/restore, background throttling) needs a separate authorized Windows
// desktop and is recorded NOT_EXECUTED, never as a PASS.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const positional = process.argv
  .slice(2)
  .filter((arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"));
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-accept-t530/win-unpacked/ZAICODE.exe"),
);
const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = option("--out") ?? path.join(path.dirname(executablePath), "t534-wave2-goal-acceptance");
const receiptPath = option("--receipt") ?? path.join(outDir, `t534-wave2-goal-acceptance-${runStamp}.json`);
const reportPath = option("--report") ?? path.join(outDir, `t534-wave2-goal-acceptance-${runStamp}.md`);

const DESKTOP_ROOT = path.resolve(__dirname, "..");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Module scope so the failure-path cleanup can reach it after main() threw. */
let fixtureHandle = null;
/** The renderer's own bound V4 client id: the command facade refuses a foreign
 *  clientId, so the session-creating fallback caches the id it read. */
let boundClient = null;

/** The receipt under construction. A thrown gate still writes what it proved. */
let evidence = {};

const sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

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

// ── what must be inside the artifact under test ──────────────────────────────
const CLI_MARKERS = [
  "guard.goalGenerationTerminal",
  "expectedTargetID",
  "overTerminalHumanInputID",
  "terminalReactivationRefusal",
  "the goal generation this automatic command targeted",
];
const RENDERER_MARKERS = [
  "armedOverTerminalGoal",
  "the goal is complete: this tail belongs to the settled goal",
];
const HOST_MARKERS = [
  "RETRY_EPISODE_NOT_DUE",
  "RETRY_EPISODE_TERMINAL",
  "zaicode-host-retry-episodes.json",
];
// The renderer seam this gate drives is a build-time flag: without the store
// bridge compiled in, `window.__testActions` is never registered and the whole
// Lane B silently degrades into "no seam", so the flag is part of the identity.
const SEAM_MARKERS = ["VITE_ZCODE_E2E_STORE_BRIDGE:`1`"];

function readIdentity() {
  const distRoot = path.dirname(executablePath);
  const metaPath = path.join(distRoot, "resources", "build-meta.json");
  const metadata = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;
  return {
    executable: executablePath,
    executableSha256: sha256File(executablePath),
    asar: path.join(distRoot, "resources", "app.asar"),
    asarSha256: sha256File(path.join(distRoot, "resources", "app.asar")),
    cliBundle: path.join(distRoot, "resources", "glm", "zcode.cjs"),
    cliBundleSha256: fs.existsSync(path.join(distRoot, "resources", "glm", "zcode.cjs"))
      ? sha256File(path.join(distRoot, "resources", "glm", "zcode.cjs"))
      : null,
    metadata,
  };
}

function shippedMarkers(identity) {
  const cli = fs.readFileSync(identity.cliBundle, "latin1");
  const asar = fs.readFileSync(identity.asar, "latin1");
  return {
    cli: Object.fromEntries(
      CLI_MARKERS.map((marker) => [marker, cli.split(marker).length - 1 > 0]),
    ),
    renderer: Object.fromEntries(
      RENDERER_MARKERS.map((marker) => [marker, asar.split(marker).length - 1 > 0]),
    ),
    host: Object.fromEntries(
      HOST_MARKERS.map((marker) => [marker, asar.split(marker).length - 1 > 0]),
    ),
    seam: Object.fromEntries(
      SEAM_MARKERS.map((marker) => [marker, asar.split(marker).length - 1 > 0]),
    ),
  };
}

// ── the durable ledger of THIS run, real SQLite ──────────────────────────────
const { DatabaseSync } = require("node:sqlite");

function openProfileDb(profile) {
  const candidates = [
    path.join(profile, ".zaicode", "cli", "db", "db.sqlite"),
    path.join(profile, ".zcode", "cli", "db", "db.sqlite"),
    path.join(profile, ".zaicode", "db", "db.sqlite"),
    path.join(profile, ".zcode", "db", "db.sqlite"),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  const walk = (dir, depth) => {
    if (depth > 5 || !fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(full, depth + 1);
        if (found) return full;
      } else if (entry.name === "db.sqlite") {
        return full;
      }
    }
    return null;
  };
  return walk(profile, 0);
}

function readTables(dbPath, wanted) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare(`select name from sqlite_master where type='table'`)
      .all()
      .map((row) => row.name);
    const out = {};
    for (const table of wanted) {
      if (!tables.includes(table)) {
        out[table] = [];
        continue;
      }
      out[table] = db.prepare(`select * from ${table}`).all();
    }
    out.__tables = tables;
    return out;
  } finally {
    db.close();
  }
}

function goalRows(dbPath) {
  return readTables(dbPath, ["session_target"]).session_target;
}

// The durable row is SQLite-shaped (snake_case); the CLI's own camelCase shape is
// what the product writes, so both spellings identify the same generation.
function goalRowId(row) {
  return row.targetID ?? row.target_id ?? null;
}

function payloadJson(row) {
  try {
    return JSON.parse(row.payload ?? "{}");
  } catch {
    return {};
  }
}

/** The queued automatic command's durable row: found by its own command id. */
function queueRowByCommandId(dbPath, commandId) {
  const rows = readTables(dbPath, ["session_input"]).session_input;
  return rows.filter((row) => (row.payload ?? "").includes(commandId));
}

/** The durable retry episode file the Host owns, read straight from the profile. */
function retryEpisodesOnDisk(profile) {
  const file = path.join(profile, "zaicode-host-retry-episodes.json");
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return { file, episodes: parsed.episodes ?? [] };
  } catch {
    return null;
  }
}

// ── the loopback provider fixture ────────────────────────────────────────────
// OpenAI chat-completions over SSE. EVERY request is held until this script
// releases the gate: a fresh session generates its title before generation A
// starts its own goal turn, so holding the whole pre-release set is what keeps A
// active while the stale automatic goal is admitted. After release each request
// gets the same fixed completion, so the recorded count is an exact dispatch
// baseline.
function startFixture() {
  const state = {
    requests: [],
    held: true,
    gate: null,
    release: () => {},
  };
  const armGate = () => {
    state.gate = new Promise((resolve) => {
      state.release = () => resolve();
    });
  };
  armGate();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.requests.push({
        url: req.url,
        at: Date.now(),
        bytes: body.length,
        tail: body.slice(-600),
      });
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "t534 fixture: only chat completions" } }));
        return;
      }
      if (state.held) {
        await state.gate;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      send({
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }],
      });
      send({
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        count: () => state.requests.length,
        requests: () => state.requests.slice(),
        releaseGate: () => {
          state.held = false;
          state.release();
        },
        close: () => server.close(),
      });
    });
  });
}

/** The supported import path the app itself reads; not a test-only backdoor. */
function writeProviderConfig(profile, fixture) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t534-fixture": {
        id: "t534-fixture",
        name: "T-534 deterministic fixture",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: fixture.baseUrl, apiKey: "t534-fixture-key" },
        models: {
          "fixture-model": {
            id: "fixture-model",
            name: "T-534 fixture model",
            attachment: true,
            tool_call: true,
            limit: { context: 200000, output: 8192 },
            modalities: { input: ["text"], output: ["text"] },
            kinds: ["openai-compatible"],
            defaultKind: "openai-compatible",
          },
        },
      },
    },
  };
  const file = path.join(configDir, "config.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

/**
 * A deterministic SAIPEN memory for the throw-away workspace: a clear board, an
 * idle state and one logged evidence event. With these, the runtime's own
 * SAIPEN goal verifier (`saipenGoalVerdict`) settles any `cc all` goal COMPLETE
 * without a model request -- which is what makes generation A's settlement
 * deterministic and keeps the provider count meaningful. This is the PRODUCT's
 * verifier reading its own on-disk memory; no verdict is inserted by hand.
 */
function writeSaipenMemory(workspace) {
  const memory = path.join(workspace, ".saipen");
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(
    path.join(memory, "BOARD.md"),
    ["# Board", "", "## DONE", "", "- [x] T-0001 seed the disposable acceptance workspace", ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(memory, "STATE.md"),
    ["---", "phase: idle", "next_action: none", "---", ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(memory, "LOG.md"),
    ["# Log", "", "- [E-0001] seeded the T-534 disposable acceptance workspace", ""].join("\n"),
  );
  return memory;
}

function profileEnv(profile, extra = {}) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t534 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    ZCODE_ZAICODE_MODE: "1",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
    ...extra,
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  // The verdict must come from the seeded board files, not from this machine's
  // real SAIPEN home: a projection from the operator's own project would make
  // the settlement depend on live SAIPEN state.
  delete env.SAIPEN_HOME;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

// ── driving the packaged renderer through the gated seam ────────────────────
async function workspaceIdOf(page, workspacePath) {
  const found = await page
    .evaluate(
      () =>
        window.__testActions?.workspaceOptions?.()?.find?.((option) => option.kind === "local")?.id ??
        null,
    )
    .catch(() => null);
  return found ?? workspacePath;
}

async function boundClientId(page) {
  return page.evaluate(() => {
    const key = "zcode-v4-client-id:v1";
    const stored = localStorage.getItem(key);
    if (!stored) throw new Error(`packaged renderer has no bound V4 client id in ${key}`);
    return stored;
  });
}

async function createSessionWithGoal(page, workspacePath, objective) {
  const workspaceId = await workspaceIdOf(page, workspacePath);
  const clientId = boundClient ?? (await boundClientId(page));
  boundClient = clientId;
  const create = await callSeam(page, workspacePath, {
    commandId: `create:${crypto.randomUUID()}`,
    clientId,
    sessionId: null,
    type: "createSession",
    payload: {
      workspaceId,
      config: {
        modelSelection: { providerId: "t534-fixture", modelId: "fixture-model" },
      },
    },
    issuedAt: Date.now(),
  });
  if (!["accepted", "duplicate"].includes(create.ack?.status) || !create.ack?.result?.sessionId) {
    return {
      seam: create.seam,
      createAck: create.ack ?? null,
      transportError: create.transportError ?? null,
    };
  }
  const sessionId = create.ack.result.sessionId;
  const goal = await callSeam(page, workspacePath, {
    commandId: `human-goal:${crypto.randomUUID()}`,
    clientId,
    sessionId,
    type: "sendGoalCommand",
    payload: { text: objective, displayText: `/goal ${objective}` },
    issuedAt: Date.now(),
  });
  return {
    seam: goal.seam,
    sessionId,
    createAck: create.ack,
    goalAck: goal.ack ?? null,
    transportError: goal.transportError ?? null,
  };
}

async function callSeam(page, workspacePath, envelope) {
  return page.evaluate(
    async ({ workspacePath, envelope }) => {
      const actions = window.__testActions;
      if (!actions?.sendConversationCommandV4) {
        return { seam: false };
      }
      try {
        const ack = await actions.sendConversationCommandV4({ workspacePath, envelope });
        return { seam: true, ack };
      } catch (error) {
        return { seam: true, transportError: String(error?.stack ?? error).slice(0, 500) };
      }
    },
    { workspacePath, envelope },
  );
}

/** CAS commands follow the pane's own bounded rule: a stale ack with
 *  `revisionAtDecision` is the only authoritative retry base. */
async function dispatchCas(page, workspacePath, sessionId, type, payload) {
  let baseRevision = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = await callSeam(page, workspacePath, {
      commandId: `cas-${type}-${crypto.randomUUID()}`,
      clientId: boundClient,
      sessionId,
      baseRevision,
      type,
      payload,
      issuedAt: Date.now(),
    });
    const ack = result.ack;
    if (ack?.status === "stale" && typeof ack.revisionAtDecision === "number") {
      baseRevision = ack.revisionAtDecision;
      continue;
    }
    return { ...result, attempts: attempt + 1 };
  }
  return { seam: true, exhausted: true };
}

/** The Host retry bridge, called exactly the way the product's own preload
 *  exposes it: report what failed, let the Host decide the deadline, claim the
 *  due episode through the Host so two windows cannot dispatch it twice. */
async function reportRetryFailure(page, payload) {
  return page.evaluate(
    (body) =>
      window.zcode.reportHostRetryFailure(body).then(
        (result) => ({ ok: true, result }),
        (error) => ({ ok: false, error: String(error?.message ?? error).slice(0, 400) }),
      ),
    payload,
  );
}

async function retryBridge(page, method, payload) {
  return page.evaluate(
    ({ method, body }) =>
      window.zcode[method](body).then(
        (result) => ({ ok: true, result }),
        (error) => ({ ok: false, error: String(error?.message ?? error).slice(0, 400) }),
      ),
    { method, body: payload },
  );
}


async function waitFor(predicate, timeoutMs, label, intervalMs = 1_000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
    }
    await sleep(intervalMs);
  }
}

/** The packaged app on its own disposable profile, driven over CDP. */
async function drivePackagedApp(profile, fixture, evidence, record, workspace) {
  const { _electron } = require("playwright-core");
  const { QUIET_LAUNCH_ARGS, installQuietWindows } = require(
    path.join(DESKTOP_ROOT, "scripts", "quiet-electron.cjs"),
  );
  const app = await _electron.launch({
    executablePath,
    args: [
      `--user-data-dir=${profile}`,
      `--open-workspace=${workspace}`,
      ...QUIET_LAUNCH_ARGS,
    ],
    env: profileEnv(profile),
    timeout: 120_000,
  });
  installQuietWindows(app);
  const pid = app.process().pid;
  const handle = { app, pid };
  try {
    const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath("userData"));
    record("profile", { profile, userData, pid });
    assert.equal(
      path.resolve(userData),
      path.resolve(profile),
      "the packaged app runs on its own disposable profile",
    );

    const deadline = Date.now() + 240_000;
    let page = null;
    let lastWindowProbe = 0;
    while (Date.now() < deadline && !page) {
      for (const candidate of app.windows()) {
        try {
          const bridged = await candidate.evaluate(
            () =>
              typeof window.zcode?.reportHostRetryFailure === "function" &&
              Boolean(window.__testActions?.sendConversationCommandV4),
          );
          if (bridged) {
            page = candidate;
            break;
          }
        } catch {
          // still navigating
        }
      }
      if (!page) {
        if (Date.now() - lastWindowProbe > 15_000) {
          lastWindowProbe = Date.now();
          // Diagnostic only: the packaged window can take a long time on a cold
          // profile, and "no window" is a different failure from "no bridge".
          record("window-probe", {
            windows: app.windows().length,
            urls: app.windows().map((candidate) => candidate.url()),
            bridged: app.windows().length > 0,
          });
        }
        await sleep(500);
      }
    }
    record("renderer", { url: page?.url() ?? null, bridged: Boolean(page) });
    assert.ok(page, "the packaged renderer exposes the gated E2E command seam");
    evidence.checks.e2eSeamRegistered = true;

    const composerSelectors = [
      '[data-testid="v4-new-session"]',
      '[data-testid="v4-session-new"]',
      '[data-testid="v4-new-task"]',
      'button:has-text("New session")',
      'button:has-text("New chat")',
      'button:has-text("New task")',
      '[data-testid^="v4-session-item"]',
    ];
    for (const selector of composerSelectors) {
      const target = page.locator(selector).first();
      if ((await target.count()) === 0) continue;
      try {
        await target.click({ timeout: 5_000 });
        await sleep(2_500);
      } catch {
        continue;
      }
      if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) break;
    }

    async function submitComposer(text) {
      for (const selector of [
        '[data-testid="v4-composer-input"]',
        '[data-testid="v4-composer"] textarea',
        '[data-testid="v4-composer"] [contenteditable="true"]',
      ]) {
        const editable = page.locator(selector).first();
        if ((await editable.count().catch(() => 0)) === 0) continue;
        try {
          await editable.fill(text, { timeout: 20_000 });
          const send = page.locator('[data-testid="v4-composer-send"]').first();
          if ((await send.count().catch(() => 0)) > 0) {
            await send.click({ timeout: 20_000 });
          } else {
            await page.keyboard.press("Enter");
          }
          return selector;
        } catch {
          continue;
        }
      }
      return null;
    }

    return { handle, page, submitComposer };
  } catch (error) {
    await shutdown(handle);
    throw error;
  }
}

async function shutdown(handle) {
  if (!handle) return;
  try {
    await handle.app.close();
  } catch {
    // fall through to the PID kill
  }
  killTree(handle.pid);
  await sleep(2_000);
}

/** The durable project/session identity the retry episodes are scoped to. The
 *  scheduler's key is (projectKey, sessionId, commandId); taking the project key
 *  from the real session row -- instead of a made-up one -- is what makes the
 *  episode belong to the work under test. */
function projectKeyOfSession(dbPath, sessionId) {
  try {
    const rows = readTables(dbPath, ["session"]).session;
    const row = rows.find((entry) => (entry.id ?? entry.session_id) === sessionId) ?? rows.at(-1);
    if (!row) return null;
    return row.projectKey ?? row.project_key ?? row.project_id ?? null;
  } catch {
    return null;
  }
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  fs.mkdirSync(outDir, { recursive: true });
  evidence = { failed: false, error: null };

  const identity = readIdentity();
  const markers = shippedMarkers(identity);
  evidence = {
    ...evidence,
    schema: "zaicode-t534-wave2-goal-acceptance/1",
    sourceTicket: "T-534",
    sourceReceipts: ["SRC-381"],
    traceability: {
      scenario: "SRC-377 Wave 2 (packaged end-to-end goal acceptance)",
      primaryInvariant:
        "completed goal generation + no new human authorization = zero automatic execution for that generation",
    },
    startedAt: new Date().toISOString(),
    identity,
    markers,
    checks: {},
    steps: [],
    lanes: { laneA: "IN_PROGRESS", laneB: "IN_PROGRESS", laneC: "NOT_EXECUTED" },
    notExecuted: {
      laneC:
        "real OS focus change, minimize/restore and background throttling need a separate authorized Windows desktop; a profile-only run cannot prove them",
    },
  };
  const record = (name, observation) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...observation });
  };

  // ── Lane A: the invariant's code is in the artifact, not merely in the source tree.
  for (const [marker, present] of Object.entries(markers.cli)) {
    evidence.checks[`cliCarries:${marker}`] = present;
    assert.equal(present, true, `the packaged CLI must carry the T-529 fence marker: ${marker}`);
  }
  for (const [marker, present] of Object.entries(markers.renderer)) {
    evidence.checks[`rendererCarries:${marker}`] = present;
    assert.equal(present, true, `the packaged renderer must carry the T-524 tail marker: ${marker}`);
  }
  for (const [marker, present] of Object.entries(markers.host)) {
    evidence.checks[`hostCarries:${marker}`] = present;
    assert.equal(present, true, `the packaged main process must carry the retry scheduler marker: ${marker}`);
  }
  for (const [marker, present] of Object.entries(markers.seam)) {
    evidence.checks[`seamCompiledIn:${marker}`] = present;
    assert.equal(
      present,
      true,
      "the packaged renderer was built without VITE_ZCODE_E2E_STORE_BRIDGE=1, so window.__testActions never registers and Lane B cannot run; rebuild with the flag",
    );
  }
  record("shipped-markers", markers);
  evidence.lanes.laneA = "PASS";

  // ── Lane B: the real Wave 2 scenario on the packaged app.
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t534-"));
  fs.writeFileSync(
    path.join(profile, "zaicode-engines.json"),
    JSON.stringify({ keepWindowsRolling: false }),
  );
  const disposableWorkspace = path.join(profile, "workspace");
  fs.mkdirSync(disposableWorkspace, { recursive: true });
  fs.writeFileSync(path.join(disposableWorkspace, "README.md"), "T-534 disposable workspace\n");
  const saipenMemory = writeSaipenMemory(disposableWorkspace);
  evidence.profile = profile;
  evidence.saipenMemory = saipenMemory;

  const fixture = await startFixture();
  fixtureHandle = fixture;
  const configFile = writeProviderConfig(profile, fixture);
  evidence.fixture = { baseUrl: fixture.baseUrl, configFile };
  record("local-fixture", evidence.fixture);

  let handle = null;
  let fixtureClosed = false;
  const closeFixture = () => {
    if (!fixtureClosed) {
      fixtureClosed = true;
      fixture.close();
    }
  };

  const OBJECTIVE = "cc all";
  let autoGoalCommandId = null;
  let requestCountBeforeRelease = 0;
  let targetABefore = null;
  let sessionId = null;

  try {
    const driven = await drivePackagedApp(profile, fixture, evidence, record, disposableWorkspace);
    handle = driven.handle;
    const page = driven.page;

    // 1. The human creates generation A. The composer is the operator's own
    //    surface; when the packaged window never reaches it, the SAME production
    //    command surface is used instead: the renderer's own `__testActions` seam
    //    sends the operator's `/goal` text through the real v4 command service.
    let submitted = await driven.submitComposer(`/goal ${OBJECTIVE}`);
    const viaComposer = Boolean(submitted);
    if (!viaComposer) {
      submitted = await createSessionWithGoal(page, disposableWorkspace, OBJECTIVE);
      assert.ok(
        submitted?.seam,
        `the E2E command seam stayed wired: ${JSON.stringify(submitted).slice(0, 400)}`,
      );
      assert.ok(
        !submitted.transportError,
        `the human goal reached the CLI: ${submitted.transportError}`,
      );
      assert.ok(
        ["accepted", "duplicate"].includes(submitted.goalAck?.status),
        `the human /goal was admitted: ${JSON.stringify(submitted).slice(0, 500)}`,
      );
    }
    record("human-goal-submitted", { viaComposer });
    evidence.checks.humanGoalSubmitted = true;

    // 2. Generation A's model activity reaches the fixture and remains held open.
    await waitFor(() => fixture.count() >= 1, 180_000, "the goal turn reached the loopback fixture");
    requestCountBeforeRelease = fixture.count();
    record("goal-turn-held", {
      requests: requestCountBeforeRelease,
      // Diagnostic only: the pre-release requests are frozen together. A fresh
      // session may generate its title before generation A's goal turn; recording
      // both identifies them and preserves the exact zero-dispatch baseline.
      seen: fixture.requests().map((entry) => ({ url: entry.url, bytes: entry.bytes, tail: entry.tail.slice(0, 400) })),
    });

    // 3. The durable generation A row, read while it is still active, plus the
    //    session it belongs to.
    const dbPath = await waitFor(() => openProfileDb(profile), 150_000, "the durable ledger");
    const activeGoal = await waitFor(
      () => goalRows(dbPath).find((row) => JSON.stringify(row).includes(OBJECTIVE)) ?? null,
      60_000,
      "durable goal generation A",
    );
    assert.ok(activeGoal, "goal generation A is durable in session_target");
    evidence.goalGenerationA = activeGoal;
    evidence.checks.goalGenerationACreated = true;

    sessionId =
      submitted?.sessionId ??
      (await waitFor(async () => {
        const { session } = readTables(dbPath, ["session"]);
        return session.at(-1)?.id ?? null;
      }, 30_000, "the durable session id"));
    const projectKey = await waitFor(
      () => projectKeyOfSession(dbPath, sessionId),
      30_000,
      "the durable project key",
    );
    record("session", { sessionId, projectKey });

    // 4. AutoRetry ON evidence: a transient Host failure for the UNFINISHED work
    //    is reported through the real preload bridge. The Host -- not this script
    //    -- schedules the deadline, and an early claim is refused NOT_DUE.
    const unfinishedFailure = await reportRetryFailure(page, {
      projectKey,
      sessionId,
      commandId: `t534-auto-retry-${crypto.randomUUID()}`,
      reason: "T-534 Wave 2: transient failure while the goal is unfinished",
      failureKind: "transient",
      retryAfterMs: 4_000,
      maxAttempts: 8,
    });
    record("retry-reported-while-unfinished", unfinishedFailure);
    assert.equal(unfinishedFailure.ok, true, `the Host accepted the failure report: ${unfinishedFailure.error}`);
    const episodeId = unfinishedFailure.result?.episode?.episodeId ?? null;
    assert.ok(episodeId, "the Host returned a durable retry episode identity");
    assert.equal(unfinishedFailure.result?.episode?.status, "scheduled", "unfinished work still retries");
    evidence.checks.autoRetrySchedulesUnfinishedFailure = true;

    const durableBefore = retryEpisodesOnDisk(profile);
    record("retry-episode-durable", {
      file: durableBefore?.file ?? null,
      status: durableBefore?.episodes?.find((row) => row.episodeId === episodeId)?.status ?? null,
    });
    assert.equal(
      durableBefore?.episodes?.find((row) => row.episodeId === episodeId)?.status,
      "scheduled",
      "the Host committed the retry deadline to disk",
    );
    evidence.checks.retryDeadlineDurable = true;

    const notDue = await retryBridge(page, "claimHostRetryEpisode", { episodeId });
    record("retry-claim-not-due", notDue);
    assert.match(
      notDue.ok ? String(notDue.result) : notDue.error,
      /NOT_DUE|not due/i,
      "a retry that is not due cannot be dispatched",
    );
    evidence.checks.retryClaimRefusedBeforeDeadline = true;

    // 5. The AUTOMATIC goal is admitted against the still-active generation A.
    //    The `auto-goal:` command id and the agent_runtime provenance are what
    //    the product's own Auto Goal tail sends; admission decides, not this script.
    autoGoalCommandId = `auto-goal:t534-e2e-${crypto.randomUUID()}`;
    const admission = await callSeam(page, disposableWorkspace, {
      commandId: autoGoalCommandId,
      clientId: boundClient,
      sessionId,
      type: "sendGoalCommand",
      payload: {
        text: OBJECTIVE,
        displayText: `/goal ${OBJECTIVE}`,
        inputProvenance: { origin: "agent_runtime", source: "goal_autocontinuation" },
      },
      issuedAt: Date.now(),
    });
    record("automatic-goal-admission", admission);
    assert.equal(admission.seam, true, "the E2E command seam is wired to the production service");
    assert.ok(
      !admission.transportError,
      `the automatic goal admission reached the CLI: ${admission.transportError}`,
    );
    assert.ok(
      ["accepted", "duplicate"].includes(admission.ack?.status),
      `the automatic goal was admitted into the queue: ${JSON.stringify(admission.ack)}`,
    );
    evidence.checks.autoGoalAdmittedWhileBusy = true;

    // 6. The queue auto-drain must be armed so the queued item is promoted by the
    //    same production path the Auto Goal tail relies on.
    const drain = await dispatchCas(page, disposableWorkspace, sessionId, "setAutoDrain", {
      autoDrain: true,
    });
    record("auto-drain-armed", drain);

    // 7. The queued item's durable binding: admitted against A while A was active.
    const queueRowBefore = await waitFor(
      () => queueRowByCommandId(dbPath, autoGoalCommandId).at(0) ?? null,
      60_000,
      "the queued automatic goal row",
    );
    const admittedIntent = payloadJson(queueRowBefore).conversationInputIntent ??
      payloadJson(queueRowBefore).intent ?? {};
    evidence.queueBinding = {
      rowId: queueRowBefore.id,
      status: queueRowBefore.status,
      goalGenerationId: admittedIntent?.provenance?.goalGenerationId ?? null,
      goalGenerationStatus: admittedIntent?.provenance?.goalGenerationStatus ?? null,
      origin: admittedIntent?.provenance?.origin ?? null,
    };
    assert.equal(
      evidence.queueBinding.goalGenerationId,
      goalRowId(activeGoal),
      "the queued automatic command is bound to generation A",
    );
    assert.equal(
      evidence.queueBinding.goalGenerationStatus,
      "active",
      "the binding was recorded while generation A was still active",
    );
    assert.equal(evidence.queueBinding.origin, "agent_runtime", "the command is classified automatic");
    evidence.checks.autoGoalBoundToActiveGeneration = true;

    // 8. Release the held pre-release requests. The deterministic SAIPEN verifier
    //    settles A complete with only those two responses, and nothing further.
    fixture.releaseGate();
    await waitFor(
      () => goalRows(dbPath).find((row) => goalRowId(row) === goalRowId(activeGoal))?.status === "complete",
      180_000,
      "generation A settles complete",
    );
    evidence.checks.generationASettledComplete = true;

    // Immutable baseline: the settled row, captured AFTER the terminal transition.
    targetABefore = goalRows(dbPath).find((row) => goalRowId(row) === goalRowId(activeGoal));
    assert.equal(targetABefore.status, "complete", "the baseline is the settled generation");

    // 9. The queued automatic goal is promoted and must be refused at the durable
    //    boundary. The auto-drain fires first; the explicit `sendQueuedNow` (the
    //    same promotion command) then returns the refusal ACK to this driver.
    evidence.promotionAttempts = [];
    const promotion = await waitFor(async () => {
      const attempt = await dispatchCas(page, disposableWorkspace, sessionId, "sendQueuedNow", {
        queueItemId: evidence.queueBinding.rowId,
        // Promoting while the queue holds other work needs the same disposition
        // the pane sends; keeping the queue is what exposes the refusal to THIS
        // promotion instead of a held-queue requirement.
        heldQueueDisposition: "keepQueueAndSend",
      });
      const ack = attempt.ack;
      evidence.promotionAttempts.push({
        at: new Date().toISOString(),
        attempts: attempt.attempts,
        exhausted: attempt.exhausted ?? false,
        transportError: attempt.transportError ?? null,
        ack: ack ?? null,
      });
      if (ack?.status === "failed" && ack?.reasonCode === "guard.goalGenerationTerminal") return attempt;
      // The auto-drain may hold the reservation mid-promotion; retry the same
      // bounded way the pane does, keeping every observation for the receipt.
      await sleep(3_000);
      return null;
    }, 120_000, "the stale promotion refusal").catch((error) => ({ error: String(error) }));
    evidence.promotionOutcome = promotion;
    if (promotion.error) {
      // A failed run still owes the diagnosis: the ACKs the promotion actually
      // returned separate "the fence never answered" from "the fence answered
      // and this driver missed it".
      throw new Error(
        `the stale promotion returned no refusal ACK; attempts=${JSON.stringify(
          (evidence.promotionAttempts ?? []).map((a) => a.ack ?? a.transportError ?? a.exhausted),
        ).slice(0, 1_200)}`,
      );
    }
    const refusalAck = promotion.ack;
    assert.ok(
      refusalAck,
      `the stale promotion returned a refusal ACK: ${JSON.stringify(promotion).slice(0, 600)}`,
    );
    assert.equal(refusalAck.status, "failed", `the refusal ACK status: ${refusalAck.status}`);
    assert.equal(
      refusalAck.reasonCode,
      "guard.goalGenerationTerminal",
      `the refusal ACK reasonCode: ${refusalAck.reasonCode}`,
    );
    assert.match(
      String(refusalAck.message ?? ""),
      /the goal generation this automatic command targeted is complete/,
      `the refusal message names the settled generation: ${refusalAck.message}`,
    );
    evidence.refusalAck = refusalAck;
    evidence.checks.stalePromotionRefused = true;

    // 10. Zero provider dispatch for the refused command: the count may not move
    //     beyond the pre-release end of the fixture, and after settlement no
    //     request may be made at all for that generation.
    const requestsAfterRefusal = fixture.count();
    assert.ok(requestCountBeforeRelease >= 1, "generation A occupied the fixture before it settled");
    evidence.fixtureRequests = { afterGoalTurn: requestCountBeforeRelease, afterRefusal: requestsAfterRefusal };
    assert.equal(
      requestsAfterRefusal,
      requestCountBeforeRelease,
      "no model request may be dispatched for the refused stale command",
    );
    evidence.checks.zeroProviderDispatchForRefusal = true;

    // 11. The durable generation A row is byte-identical, and the queue item
    //     stayed queued (reservation rolled back, nothing promoted).
    const targetAfter = goalRows(dbPath).find((row) => goalRowId(row) === goalRowId(activeGoal));
    assert.deepEqual(targetAfter, targetABefore, "generation A's durable row is untouched");
    evidence.checks.durableRowImmutable = true;
    const queueRowAfter = queueRowByCommandId(dbPath, autoGoalCommandId).at(0);
    assert.ok(queueRowAfter, "the refused queue item still exists");
    assert.equal(queueRowAfter.promoted_sequence ?? null, null, "the refused item was never promoted");
    evidence.checks.refusedItemStillQueued = true;

    // 12. Stale Host retry delivery for the SETTLED generation. The AutoRetry
    //     tail's terminal settlement is the documented bridge call
    //     `settleHostRetryEpisode`; after it, the due-or-overdue episode can
    //     never be claimed again -- and nothing it could have dispatched moved
    //     the transport count.
    const waitPastDeadline = Date.now() + 8_000;
    while (Date.now() < waitPastDeadline) await sleep(1_000);
    evidence.retryDeadlinePassed = true;

    const settled = await retryBridge(page, "settleHostRetryEpisode", { episodeId });
    record("retry-settled-terminal", settled);
    assert.equal(settled.ok, true, `the terminal settlement reached the Host: ${settled.error}`);
    const settledEpisode = settled.result?.episode ?? settled.result;
    evidence.checks.retryEpisodeSettledTerminal = settledEpisode?.status === "settled";
    assert.equal(settledEpisode?.status, "settled", "the episode is terminal, not merely rescheduled");

    const claimAfterSettle = await retryBridge(page, "claimHostRetryEpisode", { episodeId });
    record("retry-claim-after-settle", claimAfterSettle);
    assert.match(
      claimAfterSettle.ok ? String(claimAfterSettle.result) : claimAfterSettle.error,
      /TERMINAL|settled|cancelled/i,
      "a settled episode can never be claimed again: no stale delivery resurrects closed work",
    );
    evidence.checks.staleRetryDeliveryRefused = true;

    const durableAfterSettle = retryEpisodesOnDisk(profile);
    record("retry-episode-durable-terminal", {
      status: durableAfterSettle?.episodes?.find((row) => row.episodeId === episodeId)?.status ?? null,
    });
    assert.ok(
      ["settled", "cancelled"].includes(
        durableAfterSettle?.episodes?.find((row) => row.episodeId === episodeId)?.status,
      ),
      "the terminal retry settlement is durable, not renderer-local",
    );
    evidence.checks.retryTerminalDurable = true;
    assert.equal(
      fixture.count(),
      requestCountBeforeRelease,
      "a refused stale retry delivery dispatches nothing at the transport boundary",
    );
    evidence.checks.zeroProviderDispatchForStaleRetry = true;

    // 13. A fresh HUMAN goal still creates the next generation and still runs.
    let humanB = null;
    if (viaComposer) {
      humanB = await driven.submitComposer("/goal close the t534 human control ticket");
    }
    if (!humanB) {
      const control = await callSeam(page, disposableWorkspace, {
        commandId: `human-goal-b:${crypto.randomUUID()}`,
        clientId: boundClient,
        sessionId,
        type: "sendGoalCommand",
        payload: {
          text: "close the t534 human control ticket",
          displayText: "/goal close the t534 human control ticket",
          // The refused automatic item is still queued, so the session's input
          // routing is "choice". The operator's own goal keeps the queue, the
          // same disposition the desktop composer sends.
          heldQueueDisposition: "keepQueueAndSend",
        },
        issuedAt: Date.now(),
      });
      assert.ok(
        control.seam,
        `the E2E command seam stayed wired: ${JSON.stringify(control).slice(0, 400)}`,
      );
      assert.ok(
        !control.transportError,
        `the human control goal reached the CLI: ${control.transportError}`,
      );
      assert.ok(
        ["accepted", "duplicate"].includes(control.ack?.status),
        `the human control /goal was admitted: ${JSON.stringify(control).slice(0, 500)}`,
      );
      humanB = control.ack;
    }
    record("human-generation-b", { viaComposer: Boolean(viaComposer), ack: humanB });
    const generationB = await waitFor(
      () =>
        goalRows(dbPath).find(
          (row) =>
            goalRowId(row) !== goalRowId(activeGoal) &&
            JSON.stringify(row).includes("t534 human control"),
        ) ?? null,
      90_000,
      "generation B",
    );
    assert.ok(generationB, "a fresh human /goal creates the next goal generation");
    evidence.goalGenerationB = generationB;
    evidence.checks.humanCreatesNextGeneration = true;

    // The new human work must actually EXECUTE: the transport count rises after
    // generation A is terminal, so the fence has not silenced the operator.
    const requestsForHumanWork = await waitFor(
      () => (fixture.count() > requestCountBeforeRelease ? fixture.count() : null),
      120_000,
      "generation B reaches the provider fixture",
    );
    evidence.fixtureRequests.afterHumanGoal = requestsForHumanWork;
    assert.ok(
      requestsForHumanWork > requestCountBeforeRelease,
      "new human work still dispatches after the previous generation settled complete",
    );
    evidence.checks.humanWorkStillDispatches = true;

    // 14. Negative control: a FAILURE OF UNFINISHED work still schedules. The
    //     new episode belongs to a different command (a different provider turn
    //     of the still-open session), which is legitimate work rather than a
    //     stale resurrection of generation A.
    const controlFailure = await reportRetryFailure(page, {
      projectKey,
      sessionId,
      commandId: `t534-auto-retry-b-${crypto.randomUUID()}`,
      reason: "T-534 Wave 2 negative control: failure of unfinished human work",
      failureKind: "transient",
      retryAfterMs: 2_000,
      maxAttempts: 8,
    });
    record("retry-reported-for-unfinished-control", controlFailure);
    assert.equal(controlFailure.ok, true, `the control report reached the Host: ${controlFailure.error}`);
    const controlEpisodeId = controlFailure.result?.episode?.episodeId ?? null;
    assert.equal(controlFailure.result?.episode?.status, "scheduled", "unfinished control work retries");
    evidence.checks.unfinishedFailureStillSchedules = true;

    const dueControl = await waitFor(
      async () => (Date.now() >= (controlFailure.result?.episode?.nextAt ?? Infinity) ? true : null),
      15_000,
      "the control episode becomes due",
    );
    record("retry-control-due", { dueControl });
    const claimControl = await retryBridge(page, "claimHostRetryEpisode", { episodeId: controlEpisodeId });
    record("retry-claim-control-due", claimControl);
    evidence.checks.unfinishedRetryClaimableWhenDue = claimControl.ok === true;
    assert.equal(claimControl.ok, true, `a due retry of unfinished work can be claimed: ${claimControl.error}`);

    // 15. What the durable boundary actually holds after the terminal fence: the
    //     app's own settings file and the CLI queue authorization entry. The
    //     renderer's Auto Goal / AutoRetry toggles are session UI state this
    //     fixture never flips, so "user switches remain ON" is NOT claimed here
    //     -- it would need a run that toggles them and reads them back.
    const settingsFiles = [];
    const walkSettings = (dir, depth) => {
      if (depth > 4) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkSettings(full, depth + 1);
        } else if (/setting(s)?[^/]*\.json$/i.test(entry.name)) {
          settingsFiles.push(full);
        }
      }
    };
    walkSettings(profile, 0);
    const queueStateRow =
      readTables(dbPath, ["session_entry"]).session_entry.find(
        (row) => (row.id ?? "").startsWith("v4_queue_state:") || row.type === "v4/queue_state",
      ) ?? null;
    let queueStateData = null;
    if (queueStateRow) {
      try {
        queueStateData = JSON.parse(queueStateRow.data ?? "{}");
      } catch {
        queueStateData = null;
      }
    }
    record("user-switches", {
      settingsFiles,
      queueState: queueStateData,
      queueStateReasonCode: queueStateData?.pauseReasonCode ?? null,
      autoGoalCommandAcceptedAfterComplete: Boolean(humanB),
    });
    evidence.checks.durableQueueStateRecorded = Boolean(queueStateRow && settingsFiles.length > 0);

    evidence.lanes.laneB = "PASS";
    evidence.verdict = {
      laneA: "PASS",
      laneB: "PASS",
      laneC: "NOT_EXECUTED",
      paidCredentialUsed: false,
      simulated: {
        goalVerification:
          "the product's own SAIPEN verifier read a seeded throw-away board/state memory; no verdict was inserted by hand and no model wrote one",
        provider: "loopback OpenAI-SSE fixture owned by this script; every request is a fixed completion",
        hostRetrySettlement:
          "the terminal settlement is the documented renderer bridge call settleHostRetryEpisode, the same call the AutoRetry tail makes; no durable file was hand-edited",
      },
      notExecuted: [
        "Lane C: real OS focus change, minimize/restore and background throttling need a separate authorized Windows desktop",
        "Host restart and renderer reload durability legs (SRC-377 Wave 6) are proven by their own gates, not by this fixture",
        "user switch toggles: the renderer's Auto Goal / AutoRetry switches are session UI state this fixture never flips, so 'switches remain ON' is not claimed from this run",
      ],
    };
  } finally {
    await shutdown(handle);
    closeFixture();
  }

  evidence.finishedAt = new Date().toISOString();
  evidence.passed = Object.entries(evidence.checks).every(([, value]) => value === true);
  fs.writeFileSync(receiptPath, `${JSON.stringify(evidence, null, 2)}\n`);
  fs.writeFileSync(reportPath, `${renderMarkdown(evidence)}\n`);
  console.log(`[t534] receipt: ${receiptPath}`);
  console.log(`[t534] report: ${reportPath}`);
  console.log(`[t534] checks=${JSON.stringify(evidence.checks)}`);
  if (!evidence.passed) process.exitCode = 1;
}

/** The Markdown receipt: the same facts as the JSON, readable without a parser. */
function renderMarkdown(source) {
  const lines = [];
  lines.push("# T-534 Wave 2 deterministic packaged end-to-end goal acceptance");
  lines.push("");
  lines.push(`- ticket: T-534 (SRC-381, scenario SRC-377 Wave 2)`);
  lines.push(`- artifact: \`${source.identity.executable}\``);
  lines.push(`- executable sha256: \`${source.identity.executableSha256}\``);
  lines.push(`- app.asar sha256: \`${source.identity.asarSha256}\``);
  const meta = source.identity.metadata;
  if (meta) {
    lines.push(
      `- build identity: appVersion ${meta.appVersion}, commit ${meta.buildCommitId}, dirty ${meta.workingTreeDirty}, built ${meta.buildTime}`,
    );
  }
  lines.push(`- runtime sha256 (CLI bundle): \`${source.identity.cliBundleSha256 ?? "absent"}\``);
  lines.push(`- started: ${source.startedAt} · finished: ${source.finishedAt ?? "not finished"}`);
  lines.push(`- passed: ${source.passed === true}`);
  lines.push("");
  lines.push("## Lanes");
  lines.push("");
  for (const [lane, state] of Object.entries(source.lanes)) {
    lines.push(`- ${lane}: ${state}`);
  }
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  for (const [name, value] of Object.entries(source.checks)) {
    lines.push(`- ${name}: ${value}`);
  }
  lines.push("");
  lines.push("## Provider dispatch (transport boundary)");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(source.fixtureRequests ?? null, null, 2));
  lines.push("```");
  lines.push("");
  lines.push("## Primary invariant");
  lines.push("");
  lines.push(
    "Completed goal generation + no new human authorization = zero automatic execution for that generation.",
  );
  lines.push("");
  lines.push("## Simulated (recorded exactly)");
  lines.push("");
  for (const [name, note] of Object.entries(source.verdict?.simulated ?? {})) {
    lines.push(`- ${name}: ${note}`);
  }
  lines.push("");
  lines.push("## Not executed");
  lines.push("");
  for (const note of source.verdict?.notExecuted ?? []) {
    lines.push(`- ${note}`);
  }
  lines.push("");
  lines.push("## Failure");
  lines.push("");
  lines.push(source.failed ? `FAILED: ${source.error}` : "none");
  return lines.join("\n");
}

main().catch((error) => {
  fixtureHandle?.close();
  // A failed run still owes its evidence: what the gate proved before it broke
  // is what the ticket is judged on, so the receipt is written on failure too.
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const failed = evidence
      ? { ...evidence, failed: true, error: String(error?.stack ?? error) }
      : { failed: true, error: String(error?.stack ?? error) };
    fs.writeFileSync(receiptPath, `${JSON.stringify(failed, null, 2)}\n`);
    fs.writeFileSync(reportPath, `${renderMarkdown(failed)}\n`);
    console.log(`[t534] receipt (failed): ${receiptPath}`);
  } catch {
    // the receipt directory itself was unreachable; the log line is the record
  }
  console.error(`[t534] FAILED: ${error?.stack ?? error}`);
  process.exitCode = 1;
});