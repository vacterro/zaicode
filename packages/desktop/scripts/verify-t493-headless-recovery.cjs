// T-493 packaged Windows acceptance: headless queue recovery + non-retryable request handling.
//
//   node packages/desktop/scripts/verify-t493-headless-recovery.cjs [ZAICODE.exe] [--receipt FILE] [--out DIR]
//
// The ticket's hard gate (SAIHANDOFF 2026-11-04, handoffs 1 and 2). Both defects
// are about what happens when NOBODY is looking at the session:
//
//   * a queue that error-paused in a session the operator never opens again must
//     still be discovered and resumed by its owner, the agent host
//     (session-queue-eligibility.ts), with no pane involved;
//   * the end state must be REAL promotion in the durable ledger, not just a
//     setAutoDrain ACK (T-360), and never a duplicate promotion.
//
// Run 1 admits a queue behind a held turn, then the provider refuses that turn
// with a 400 invalid_request -- the literal SAITULS shape -- which pauses the
// queue with no operator action. The host takes the queue up again at once; its next
// request is held, and the app is killed with input still queued. Run 2 starts WITHOUT opening
// the workspace session, so no pane owns the queue, and the profile's own SQLite
// ledger is read back to prove the rows were promoted once, in order.
//
// Never touches the operator's profile: own throw-away profile, own data dir, own
// workspace folder, and it kills only the process tree it started (by PID). No
// mouse movement, no keyboard injection, no focus stealing (quiet-electron.cjs).

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");
const { openZaicodeQueue } = require("./zaicode-surface.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"),
);
const receiptPath =
  option("--receipt") ?? path.join(path.dirname(executablePath), "t493-headless-recovery.json");
const outDir = option("--out") ?? path.join(path.dirname(executablePath), "t493-headless-recovery");
const workspace = path.resolve(__dirname, "../../..");

const FATAL_CONSOLE =
  /before initialization|is not defined|Cannot read properties of (undefined|null)|is not a function|Maximum update depth/i;

/** Kills only the process tree this script started, never by image name. */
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

function readIdentity(exePath) {
  const meta = path.join(path.dirname(exePath), "resources", "build-meta.json");
  if (!fs.existsSync(meta)) return { executable: exePath, metadata: null };
  return { executable: exePath, metadata: JSON.parse(fs.readFileSync(meta, "utf8")) };
}

function gitHead(source) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { windowsHide: true, cwd: source, encoding: "utf8" }).trim();
  } catch (error) {
    return `unavailable: ${error.message}`;
  }
}

function readAppLogs(profile) {
  const logsDir = path.join(profile, ".zaicode", "v2", "logs");
  if (!fs.existsSync(logsDir)) return { dir: logsDir, files: [], text: "" };
  const files = fs.readdirSync(logsDir).filter((name) => name.endsWith(".log"));
  const text = files.map((name) => fs.readFileSync(path.join(logsDir, name), "utf8")).join("\n");
  return { dir: logsDir, files, text };
}

// Cold-resume telemetry leaves the CLI runtime as structured JSONL events, not
// as desktop log lines. Both are collected: the desktop log proves the app came
// up, the CLI JSONL proves what resume actually did to the ledger.
function readCliEvents(profile) {
  const logDir = path.join(profile, ".zcode", "cli", "log");
  if (!fs.existsSync(logDir)) return { dir: logDir, files: [], text: "" };
  const files = fs.readdirSync(logDir).filter((name) => name.endsWith(".jsonl"));
  const text = files.map((name) => fs.readFileSync(path.join(logDir, name), "utf8")).join("\n");
  return { dir: logDir, files, text };
}



// ── local stub provider ─────────────────────────────────────────────────────
// OpenAI chat-completions over SSE. The first request is held open until the
// script releases the gate, which is what makes the operator's turn "long" and
// forces subsequent sends into the queue instead of a fresh turn.
function startStubProvider() {
  const state = {
    port: 0,
    baseUrl: "",
    requests: [],
    gate: Promise.resolve(),
    release: () => {},
    holdNext: true,
    // T-493: when set, the next chat request is refused the way the provider refused SAITULS.
    failNext: false,
    answered: 0,
  };
  const waitForGate = () => {
    let release;
    state.gate = new Promise((resolve) => {
      release = resolve;
    });
    state.release = () => release();
  };
  waitForGate();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.requests.push({
        url: req.url,
        at: Date.now(),
        bytes: body.length,
        tail: body.slice(-400),
      });
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub: only chat completions" } }));
        return;
      }
      if (state.holdNext) {
        state.holdNext = false;
        await state.gate;
      }
      if (state.failNext) {
        state.failNext = false;
        // The host delivers the next queued input at once: hold that request, so the rest of
        // the queue is still waiting when the run is killed.
        waitForGate();
        state.holdNext = true;
        const bodyText = JSON.stringify({
          error: { message: "Invalid request. Please check your input and try again.", type: "invalid_request", code: "invalid_request" },
        });
        res.writeHead(400, { "content-type": "application/json" });
        res.end(bodyText);
        state.answered += 1;
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      send({
        id: `chatcmpl-stub-${state.answered}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "stub-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }],
      });
      send({
        id: `chatcmpl-stub-${state.answered}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "stub-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
      state.answered += 1;
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.port = server.address().port;
      state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
      /**
       * Waits until `count` chat requests have arrived. The gate itself must never
       * be awaited here: it is only released when the test wants the turn to end,
       * so awaiting it would deadlock the run against its own stub.
       */
      const waitForRequests = async (count, timeoutMs) => {
        const deadline = Date.now() + timeoutMs;
        while (state.requests.length < count) {
          if (Date.now() > deadline) {
            return { arrived: state.requests.length, timedOut: true };
          }
          await sleep(250);
        }
        return { arrived: state.requests.length, timedOut: false };
      };
      resolve({ state, server, restartGate: waitForGate, waitForRequests });
    });
  });
}



/**
 * Seeds a custom provider through the profile's own legacy config.json. That file
 * is the supported import source (`readLegacyZCodeConfigProviders` ->
 * `importLegacyPersonalProviderConfig`), so this is a real configuration path,
 * not a test-only backdoor. Only a custom provider is written: the builtin
 * catalog the app ships stays untouched.
 */
function writeStubProviderConfig(profile, baseUrl) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t493-stub": {
        id: "t493-stub",
        name: "T-493 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t493-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-493 stub model",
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
  const file = path.join(configDir, "config.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}



// ── profile helpers ─────────────────────────────────────────────────────────
function profileEnv(profile, extra = {}) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t493 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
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
    ...extra,
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

async function openApp(profile, disposableWorkspace, envOverride) {
  const env = profileEnv(profile, envOverride);
  const app = await _electron.launch({
    executablePath,
    args: [
      `--user-data-dir=${profile}`,
      ...(disposableWorkspace ? ["--open-workspace", disposableWorkspace] : []),
      ...QUIET_LAUNCH_ARGS,
    ],
    env,
    timeout: 120_000,
  });
  installQuietWindows(app);
  const pid = app.process().pid;
  const pageErrors = [];
  const consoleErrors = [];
  const watch = (page) => {
    page.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 600)));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text().slice(0, 600));
    });
  };
  app.on("window", watch);
  for (const window of app.windows()) watch(window);
  const deadline = Date.now() + 120_000;
  let page;
  while (!page && Date.now() < deadline) {
    page = app.windows().find((w) => !w.isClosed() && w.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(500);
  }
  assert.ok(page, "the packaged app opens its main window");
  await page.waitForFunction(
    () => {
      const body = document.body.innerText.trim();
      return body.length > 100 && !body.includes("ZAICODE will open when preparation finishes");
    },
    null,
    { timeout: 180_000 },
  );
  return { app, page, pid, pageErrors, consoleErrors };
}

async function shutdown(handle) {
  try {
    await handle.app.close();
  } catch {
    // fall through to the PID kill
  }
  killTree(handle.pid);
  await sleep(2_000);
}

async function openSession(page) {
  const candidates = [
    '[data-testid="v4-new-session"]',
    '[data-testid="v4-session-new"]',
    '[data-testid="v4-new-task"]',
    'button:has-text("New session")',
    'button:has-text("New chat")',
    'button:has-text("New task")',
    '[data-testid^="v4-session-item"]',
  ];
  for (const selector of candidates) {
    const target = page.locator(selector).first();
    if ((await target.count()) === 0) continue;
    try {
      await target.click({ timeout: 5_000 });
    } catch {
      continue;
    }
    await sleep(2_500);
    if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return selector;
  }
  return null;
}

async function ensureComposer(page) {
  if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return true;
  await openSession(page);
  return (await page.locator('[data-testid="v4-composer"]').count()) > 0;
}

// Every ledger row carries the session it was admitted into; the recovery target
// is that session, not whatever the app happens to open after a restart.
function sessionIdOf(rows) {
  const withSession = (rows ?? []).find((row) => typeof row.session_id === "string");
  return withSession?.session_id ?? null;
}

async function queueSnapshot(page) {
  await openZaicodeQueue(page);
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="v4-queue"]');
    // The row testid is parameterized: TID_V4_QUEUE_ITEM is the prefix and
    // testId() appends the queueItemId. Nested list rows re-use that prefix, so
    // only nodes that also carry data-queue-item-id and a numeric data-index are
    // actual queue rows.
    const items = [...document.querySelectorAll('[data-testid^="v4-queue-item-"]')]
      .filter(
        (node) =>
          node.hasAttribute("data-queue-item-id") &&
          node.hasAttribute("data-index") &&
          node.hasAttribute("data-dispatch-state"),
      )
      .map((node) => ({
        id: node.getAttribute("data-queue-item-id"),
        index: Number(node.getAttribute("data-index") ?? -1),
        kind: node.getAttribute("data-kind"),
        dispatch: node.getAttribute("data-dispatch-state"),
        attachmentCount: Number(
          node.querySelector("[data-v4-queue-item-attachments]")?.getAttribute("data-attachment-count") ??
            -1,
        ),
        text: (node.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
      }));
    return {
      present: Boolean(panel),
      autoDrain: panel?.getAttribute("data-queue-auto-drain") ?? null,
      paused: Boolean(document.querySelector('[data-testid="v4-queue-paused-banner"]')),
      items,
    };
  });
}

// ── durable facts, read straight out of the profile ─────────────────────────
function openSqlite(dbPath) {
  // node:sqlite is the same driver the product's own store uses, opened
  // read-only here so an inspection can never change what is under test.
  const { DatabaseSync } = require("node:sqlite");
  return new DatabaseSync(dbPath, { readOnly: true });
}

function findDbFile(profile) {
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
        if (found) return found;
      } else if (entry.name === "db.sqlite") {
        return full;
      }
    }
    return null;
  };
  return walk(profile, 0);
}

function readLedger(dbPath) {
  const db = openSqlite(dbPath);
  try {
    const rows = db
      .prepare(
        `select id, session_id, kind, delivery, payload, admitted_sequence,
                promoted_sequence, promoted_message_id, status, status_reason
           from session_input order by session_id, admitted_sequence`,
      )
      .all();
    const sessions = db
      .prepare(`select id, title from session order by time_created desc limit 10`)
      .all();
    return { rows, sessions };
  } finally {
    db.close();
  }
}

/** The host's durable queue state of one session (`v4/queue_state`), or null before it wrote one. */
function readQueueState(dbPath, sessionId) {
  const db = openSqlite(dbPath);
  try {
    const row = db
      .prepare("select data from session_entry where session_id = ? and type = 'v4/queue_state'")
      .get(sessionId);
    return row ? JSON.parse(row.data) : null;
  } finally {
    db.close();
  }
}

// ── driving the packaged UI ────────────────────────────────────────────────
async function sendMessage(page, text) {
  const editable = page
    .locator(
      '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
    )
    .first();
  if ((await editable.count()) === 0) return { sent: false, reason: "no editable composer input" };
  const send = page.locator('[data-testid="v4-composer-send"]').first();
  try {
    await editable.fill(text, { timeout: 15_000 });
    await sleep(400);
    if (!(await send.isEnabled().catch(() => false))) {
      return { sent: false, reason: "send stayed disabled after the text was entered" };
    }
    await send.click({ timeout: 15_000 });
    await sleep(1_200);
    return { sent: true };
  } catch (error) {
    return { sent: false, reason: String(error?.message ?? error).slice(0, 200) };
  }
}

// ── main ───────────────────────────────────────────────────────────────────
async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const result = {
    schema: "zaicode-t493-headless-recovery/1",
    at: new Date().toISOString(),
    identity: {},
    checks: {},
    profile: null,
    run1: {},
    run2: {},
    logs: {},
    limits: [],
  };

  const underTest = readIdentity(executablePath);
  result.identity.package = underTest;
  result.identity.workspaceHead = gitHead(workspace);
  result.checks.packageIdentityReadable = Boolean(
    underTest.metadata?.sourceRevision && underTest.metadata?.runtimePackageIdentity,
  );
  assert.ok(
    result.checks.packageIdentityReadable,
    `the package under test carries immutable identity metadata: ${executablePath}`,
  );
  // The T-493 code has to be IN the artifact, or every later check measures the old build.
  const cliBundle = path.join(path.dirname(executablePath), "resources", "glm", "zcode.cjs");
  const bundleText = fs.existsSync(cliBundle) ? fs.readFileSync(cliBundle, "utf8") : "";
  result.identity.cliBundle = { file: cliBundle, bytes: bundleText.length };
  result.checks.bundleCarriesDeadline = bundleText.includes("COMPACT_SUMMARY_DEADLINE_EXCEEDED");
  result.checks.bundleCarriesClassifier = bundleText.includes("classifyInvalidRequestFailure");
  assert.ok(result.checks.bundleCarriesDeadline, "the packaged CLI carries the compact deadline (T-493)");
  assert.ok(
    result.checks.bundleCarriesClassifier,
    "the packaged CLI carries the invalid-request classifier (T-493)",
  );

  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t493-"));
  const disposableWorkspace = path.join(profile, "workspace");
  fs.mkdirSync(disposableWorkspace, { recursive: true });
  fs.writeFileSync(path.join(disposableWorkspace, "README.md"), "T-493 disposable workspace\n");
  result.profile = profile;
  fs.writeFileSync(
    path.join(profile, "zaicode-engines.json"),
    JSON.stringify({ keepWindowsRolling: false }),
  );

  const stub = await startStubProvider();
  const configFile = writeStubProviderConfig(profile, stub.state.baseUrl);
  result.stub = { baseUrl: stub.state.baseUrl, configFile };

  const handoff = { app: null, pid: 0 };
  try {
    // ---- run 1: admit a queue behind a held turn, then refuse that turn ----
    const first = await openApp(profile, disposableWorkspace);
    handoff.app = first.app;
    handoff.pid = first.pid;
    result.pageErrors = first.pageErrors;
    result.consoleErrors = first.consoleErrors;
    const page = first.page;
    result.checks.composerPresent = await ensureComposer(page);
    assert.ok(
      result.checks.composerPresent,
      "the packaged composer mounts on the throw-away workspace",
    );

    const primer = await sendMessage(page, "T-493 hold this turn open");
    result.run1.primer = primer;
    const held = await stub.waitForRequests(1, 120_000);
    result.run1.primerArrived = held;
    result.checks.turnReachedProvider = held.arrived >= 1;
    if (!result.checks.turnReachedProvider) {
      result.limits.push(
        `the packaged app never called the stub provider: ${JSON.stringify(primer)}`,
      );
    }

    const admissions = [];
    for (const index of [1, 2]) {
      const sent = await sendMessage(page, `T-493 queued message ${index}`);
      admissions.push({ index, sent });
      await sleep(900);
    }
    result.run1.admissions = admissions;
    const visibleQueue = await queueSnapshot(page);
    result.run1.queueAfterAdmission = visibleQueue;
    result.checks.queueVisibleBeforeFailure = visibleQueue.items.length >= 1;

    const dbPath = findDbFile(profile);
    result.run1.dbPath = dbPath;
    result.checks.ledgerFound = Boolean(dbPath);
    assert.ok(dbPath, "the run wrote a session ledger inside its own throw-away profile");
    let beforeFailure = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      beforeFailure = readLedger(dbPath);
      if (beforeFailure.rows.some((row) => row.status === "admitted")) break;
      await sleep(1_000);
    }
    const admittedBefore = beforeFailure.rows.filter((row) => row.status === "admitted");
    result.run1.ledgerBeforeFailure = {
      admittedCount: admittedBefore.length,
      rows: beforeFailure.rows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        kind: row.kind,
        delivery: row.delivery,
        status: row.status,
        admittedSequence: row.admitted_sequence,
      })),
    };
    result.checks.queuedInputsDurable = admittedBefore.length >= 1;
    if (!result.checks.queuedInputsDurable) {
      await page.screenshot({ path: path.join(outDir, "01-no-admission.png") }).catch(() => undefined);
      result.limits.push(
        "no queued input reached the ledger, so no error-paused queue could be observed; " +
          `admissions=${JSON.stringify(admissions)} queue=${JSON.stringify(visibleQueue)}`,
      );
      throw new Error("T-493 acceptance could not admit a queued input on this build");
    }
    const targetSessionId = sessionIdOf(admittedBefore);
    result.run1.targetSessionId = targetSessionId;
    result.checks.sessionIdentified = Boolean(targetSessionId);

    // ---- the 400 invalid_request: the literal SAITULS shape -----------------
    stub.state.failNext = true;
    stub.state.release();
    // The durable pause is the fact under test; the run is cut the moment it is on disk,
    // with no UI wait in between. The host may clear it within milliseconds, faster than
    // this poll, but the row keeps the reason it was paused for: that record is the proof.
    const pauseRecorded = (state) => state?.autoDrain === false || state?.pauseReason === "system_error";
    let pause = null;
    const pauseDeadline = Date.now() + 60_000;
    while (Date.now() < pauseDeadline) {
      pause = readQueueState(dbPath, targetSessionId);
      if (pauseRecorded(pause)) break;
      await sleep(100);
    }
    // ---- kill: the operator walks away and never opens this session again ---
    killTree(handoff.pid);
    handoff.app = null;
    handoff.pid = 0;
    await sleep(2_000);
    result.run1.queuePause = pause;
    // The core requirement: a non-retryable invalid_request pauses the held queue
    // instead of silently dropping it, and the pause is attributed to the SYSTEM.
    result.checks.refusalPausedTheQueue = pauseRecorded(pause);
    result.checks.refusalIsSystemPaused = pause?.pauseOrigin === "system";

    const afterRefusal = readLedger(dbPath);
    result.run1.ledgerAfterRefusal = {
      admitted: afterRefusal.rows.filter((row) => row.status === "admitted").length,
      promoted: afterRefusal.rows.filter((row) => row.status === "promoted").length,
      rows: afterRefusal.rows.map((row) => ({
        id: row.id,
        status: row.status,
        delivery: row.delivery,
      })),
    };
    // Nothing the operator queued is lost: each input is delivered or still waiting, and at
    // least one still waits, or run 2 would have nothing to prove.
    const queuedIds = new Set(admittedBefore.map((row) => row.id));
    const queuedAfter = afterRefusal.rows.filter((row) => queuedIds.has(row.id));
    result.checks.noQueuedInputLostByRefusal =
      queuedAfter.length === queuedIds.size &&
      queuedAfter.every((row) => row.status === "admitted" || row.status === "promoted");
    const waitingIds = queuedAfter.filter((row) => row.status === "admitted").map((row) => row.id);
    result.run1.waitingIds = waitingIds;
    result.checks.inputStillQueuedAtKill = waitingIds.length >= 1;

    // The stub answers every later request immediately: from here the drain must
    // run to completion with no human assist.
    stub.state.holdNext = false;
    stub.state.release();

    // ---- run 2: SAME workspace, but the session pane is never opened -------
    const run2StartedAt = new Date().toISOString();
    const second = await openApp(profile, disposableWorkspace);
    handoff.app = second.app;
    handoff.pid = second.pid;
    const page2 = second.page;
    await sleep(3_000);
    // The headless claim: the TARGET session has no pane bound to it, and this
    // script never clicks its row. If that pane did mount, the local owner would
    // act and the background owner would be untested.
    //
    // `v4-composer` is the wrong probe: the app always mounts a DRAFT pane (whose
    // root carries data-session-id="draft") on a cold workspace, so a bare composer
    // count is > 0 even when no session pane exists. The pane root names the session
    // it is bound to, so ask for the target's own pane.
    const targetPane = page2.locator(`[data-testid^="v4-session-pane-"][data-session-id="${targetSessionId}"]`);
    result.run2.paneMountedAtStart = (await targetPane.count()) > 0;
    result.run2.draftPanePresent = (await page2.locator('[data-session-id="draft"]').count()) > 0;
    result.run2.sessionRowPresent =
      (await page2.locator(`[data-testid="task-item-${targetSessionId}"]`).count()) > 0;
    result.checks.sessionPaneWasNotOpened = !result.run2.paneMountedAtStart;
    result.checks.sessionRowVisibleWithoutPane = result.run2.sessionRowPresent;

    const ledgerPath = dbPath;
    // Discover -> dispatch -> promote, all on the shipped default policy
    // (sweep 15 s, retry interval 60 s). No pref tampering.
    let drained = null;
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      drained = readLedger(ledgerPath);
      const queued = drained.rows.filter((row) => row.delivery !== "startNow");
      if (queued.length > 0 && queued.every((row) => row.status !== "admitted")) break;
      await sleep(3_000);
    }
    const promotedQueued = (drained?.rows ?? []).filter(
      (row) => row.status === "promoted" && row.delivery !== "startNow",
    );
    result.run2.ledgerAfterRecovery = {
      rows: (drained?.rows ?? []).map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        status: row.status,
        statusReason: row.status_reason,
        delivery: row.delivery,
        promotedMessageId: row.promoted_message_id,
      })),
      promotedQueued: promotedQueued.length,
    };
    // The ticket's hard requirement, in one line: promoted without a pane.
    result.checks.headlessPromotionHappened = promotedQueued.length >= 1;
    result.checks.promotionInTheOriginalSession =
      promotedQueued.length >= 1 && promotedQueued.every((row) => row.session_id === targetSessionId);
    result.checks.headlessPromotionObservedWithoutOperator =
      result.checks.sessionPaneWasNotOpened && result.checks.headlessPromotionHappened;
    result.checks.noDuplicateAdmission =
      new Set((drained?.rows ?? []).map((row) => row.id)).size === (drained?.rows ?? []).length;
    result.checks.everyPromotionHasAMessageId = promotedQueued.every((row) =>
      Boolean(row.promoted_message_id),
    );
    result.checks.noPromotedItemRestoredAsNew =
      new Set(promotedQueued.map((row) => row.promoted_message_id)).size === promotedQueued.length;
    await page2
      .screenshot({ path: path.join(outDir, "03-headless-recovered.png") })
      .catch(() => undefined);

    const logs = readAppLogs(profile);
    const cliEvents = readCliEvents(profile);
    result.logs = {
      dir: logs.dir,
      files: logs.files,
      cliDir: cliEvents.dir,
      cliFiles: cliEvents.files,
    };
    // The host itself must name this session: a delivery it attempted, not a pane's resume.
    const deliveries = cliEvents.text
      .split("\n")
      .filter((line) => line.includes('"zcode_protocol.v4.host_queue_recovery"'))
      .map((line) => JSON.parse(line))
      .filter(
        (event) =>
          event.timestamp >= run2StartedAt &&
          event.sessionId === targetSessionId &&
          event.context?.action === "deliver",
      )
      .map((event) => ({ at: event.timestamp, ...event.context }));
    result.run2.hostDeliveries = deliveries;
    // The event's stage is what the host saw right after it asked; the ledger is the proof.
    result.checks.recoveryWasAdmittedByTheHost = waitingIds.some(
      (id) =>
        deliveries.some((delivery) => delivery.headItemId === id) &&
        promotedQueued.some((row) => row.id === id),
    );
    result.checks.everyWaitingInputDelivered = waitingIds.every((id) =>
      promotedQueued.some((row) => row.id === id),
    );
    result.checks.noSessionResumedDiscard = !logs.text.includes("session_resumed");
    result.checks.noFatalConsoleErrors =
      second.consoleErrors.filter((text) => FATAL_CONSOLE.test(text)).length === 0;
    result.pageErrors = first.pageErrors.concat(second.pageErrors).slice(0, 5);
    result.consoleErrors = second.consoleErrors.slice(0, 5);
  } finally {
    await shutdown(handoff);
    stub.server.close();
  }

  result.passed = Object.entries(result.checks).every(([, value]) => value === true);
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, JSON.stringify(result, null, 2));
  console.log(
    JSON.stringify(
      {
        passed: result.passed,
        checks: result.checks,
        run1: result.run1,
        run2: result.run2,
        receipt: receiptPath,
        profile: result.profile,
        limits: result.limits,
      },
      null,
      2,
    ),
  );
  if (!result.passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[t493-headless-recovery] ${error?.stack ?? error}`);
  process.exitCode = 1;
});
