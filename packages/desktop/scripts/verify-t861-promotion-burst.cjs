// T-861 packaged acceptance (SAIHANDOFF XI D): ArrowUp in an empty composer with nothing queued brings
// the last sent message back for editing with its exact text and its attachment, without sending it
// again, without touching the queue and without changing the transcript.
//
//   node packages/desktop/scripts/verify-t861-promotion-burst.cjs [ZAICODE.exe] [--out DIR] [--receipt FILE]
//
// Own throw-away profile and workspace, a local stub provider (no real provider is called); only the
// process tree it started is killed. Helpers are the T-419 driver's.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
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
  option("--receipt") ?? path.join(path.dirname(executablePath), "t861-promotion-burst.json");
const outDir = option("--out") ?? path.join(path.dirname(executablePath), "t861-promotion-burst");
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
        body,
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
      "t865-stub": {
        id: "t865-stub",
        name: "T-419 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t419-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-419 stub model",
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
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t419 ${path.basename(profile)}`,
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

// After a restart the app may land on the workspace dashboard. Reopening the
// ORIGINAL session is the whole point of the test: clicking "new session" would
// produce an empty composer and a trivially empty queue, which is exactly how a
// lost queue could masquerade as a passing restart.
// Every ledger row carries the session it was admitted into; the recovery target
// is that session, not whatever the app happens to open after a restart.
function sessionIdOf(rows) {
  const withSession = (rows ?? []).find((row) => typeof row.session_id === "string");
  return withSession?.session_id ?? null;
}

async function resumeOriginalSession(page, sessionId) {
  if (!sessionId) return null;
  const candidates = [
    `[data-testid="task-item-${sessionId}"]`,
    `[data-session-id="${sessionId}"]`,
    `[data-task-item-key*="${sessionId}"]`,
  ];
  for (const selector of candidates) {
    const target = page.locator(selector).first();
    if ((await target.count()) === 0) continue;
    try {
      await target.click({ timeout: 10_000 });
    } catch {
      continue;
    }
    await sleep(3_000);
    if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return selector;
  }
  return null;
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
function payloadOf(row) {
  try {
    return JSON.parse(row.payload);
  } catch {
    return null;
  }
}

function attachmentsOf(row) {
  const payload = payloadOf(row) ?? {};
  const intent = payload.conversationInputIntent ?? payload.intent ?? {};
  return Array.isArray(intent.attachments) ? intent.attachments : [];
}

function artifactsRoot(profile) {
  for (const candidate of [
    path.join(profile, ".zaicode", "cli", "artifacts"),
    path.join(profile, ".zcode", "cli", "artifacts"),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// The product's own reader (NodeToolArtifactStore.readArtifactFile) writes
// files as `<toolCallId>-<artifactId><ext>` and then resolves a URI by
// readdir + `entry.includes(artifactId)`. A harness that assumes the on-disk
// name equals the URI id would report "missing" for every artifact that is
// actually present, so this must mirror the product's substring lookup.
function artifactPath(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("zcode-artifact://")) return null;
  const rest = ref.slice("zcode-artifact://".length);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const session = decodeURIComponent(rest.slice(0, slash));
  const artifactId = decodeURIComponent(rest.slice(slash + 1));
  const sessionDir = path.join(root, session);
  const direct = path.join(sessionDir, artifactId);
  if (fs.existsSync(direct)) return direct;
  let entries;
  try {
    entries = fs.readdirSync(sessionDir);
  } catch {
    return null;
  }
  const match = entries.find((entry) => entry.includes(artifactId));
  return match ? path.join(sessionDir, match) : null;
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// A prompt attachment is stored as `data:<mime>;base64,<bytes>` inside the
// artifact file, so the file's own digest is NOT the attachment digest. The
// ledger's sha256 covers the decoded attachment bytes; comparing it against the
// raw file would fail even for a perfectly preserved copy.
function decodeArtifactAttachment(file) {
  const text = fs.readFileSync(file, "utf8");
  const comma = text.indexOf(",");
  if (comma < 0 || text.slice(0, 5).toLowerCase() !== "data:") return null;
  const header = text.slice(0, comma);
  if (!header.includes(";base64")) return null;
  try {
    return Buffer.from(text.slice(comma + 1), "base64");
  } catch {
    return null;
  }
}

// ── driving the packaged UI ────────────────────────────────────────────────
async function attachFile(page, filePath) {
  // The composer's file input is the one control a black-box driver can set
  // without opening a native picker.
  const inputs = page.locator('[data-testid="v4-composer"] input[type="file"]');
  const count = await inputs.count();
  if (count === 0) return { attached: false, reason: "no file input inside the composer" };
  try {
    await inputs.first().setInputFiles(filePath, { timeout: 20_000 });
    await sleep(1_200);
    return { attached: true };
  } catch (error) {
    return { attached: false, reason: String(error?.message ?? error).slice(0, 200) };
  }
}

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


async function composerState(page) {
  return page.evaluate(() => {
    const composer = document.querySelector('[data-testid="v4-composer"]');
    const editable = composer?.querySelector('[contenteditable="true"], textarea');
    const text = editable ? ("value" in editable ? editable.value : editable.innerText) : null;
    return {
      text: typeof text === "string" ? text.trim() : null,
      attachments: composer ? composer.querySelectorAll("[data-composer-attachment-kind]").length : -1,
      attachmentNames: composer
        ? [...composer.querySelectorAll("[data-composer-attachment-kind]")].map((node) => node.textContent?.trim() ?? "")
        : [],
    };
  });
}


// Agent-turn requests only: the session-title request also quotes the first
// user message, but it carries no tools and is not a delivery of the message.
function isAgentTurn(r) {
  try {
    const parsed = JSON.parse(r.body ?? "");
    return Array.isArray(parsed?.tools) && parsed.tools.length > 0;
  } catch {
    return false;
  }
}

function lastUserText(r) {
  try {
    const msgs = JSON.parse(r.body ?? "").messages ?? [];
    const users = msgs.filter((m) => m.role === "user");
    const last = users[users.length - 1];
    return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  } catch {
    return "";
  }
}

// A delivery is the agent turn whose newest user message is the text; later
// turns legitimately carry it again as history.
function deliveriesOf(stub, needle) {
  return stub.state.requests.filter((r) => isAgentTurn(r) && lastUserText(r).includes(needle)).length;
}

function requestsMentioning(stub, needle) {
  return stub.state.requests.filter(
    (r) => r.url?.includes("/chat/completions") && isAgentTurn(r) && (r.body ?? "").includes(needle),
  ).length;
}

async function fillComposer(page, text) {
  const editable = page
    .locator('[data-testid="v4-composer"] [contenteditable="true"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer-input"]')
    .first();
  await editable.click({ timeout: 10_000 });
  await editable.fill(text, { timeout: 15_000 });
  await sleep(400);
  return editable;
}

async function waitFor(fn, timeoutMs, stepMs = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}


async function quickSend(page, text) {
  const editable = page
    .locator('[data-testid="v4-composer"] [contenteditable="true"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer-input"]')
    .first();
  await editable.click({ timeout: 10_000 });
  await editable.fill(text, { timeout: 15_000 });
  await page.keyboard.press("Enter");
}

async function main() {
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  const receipt = { ok: false, ticket: "T-861", case: "draft-promotion-burst", at: new Date().toISOString(), executablePath, checks: {}, limits: [] };
  receipt.identity = readIdentity(executablePath);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-t861b-"));
  const disposableWorkspace = path.join(profile, "workspace");
  fs.mkdirSync(disposableWorkspace, { recursive: true });
  fs.writeFileSync(path.join(disposableWorkspace, "README.md"), "T-861 disposable workspace\n");
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  const stub = await startStubProvider();
  stub.state.holdNext = true;
  writeStubProviderConfig(profile, stub.state.baseUrl);
  const file = path.join(profile, "t861-burst.txt");
  fs.writeFileSync(file, `T-861 burst attachment\n${"payload-".repeat(20)}\n`);
  const FIRST = "T-861 burst first";
  const SECOND = "T-861 burst second";
  const handle = { app: null, pid: 0 };
  try {
    const opened = await openApp(profile, disposableWorkspace);
    handle.app = opened.app;
    handle.pid = opened.pid;
    const page = opened.page;
    assert.ok(await ensureComposer(page), "the packaged composer mounts");
    const attach = await attachFile(page, file);
    assert.ok(attach.attached, `the attachment is added: ${attach.reason ?? ""}`);
    // The first message promotes the draft into a session; the second is sent
    // right behind it, before the promotion can have settled.
    const t0 = Date.now();
    await quickSend(page, FIRST);
    await quickSend(page, SECOND);
    receipt.checks.burstMs = Date.now() - t0;
    // Contract (composerShortcuts.resolveComposerEnterIntent): an Enter while the
    // previous submission is unconfirmed is "blocked" - the draft stays and a
    // visible notice says so. Either outcome is acceptable here: the second
    // send was admitted, or it was visibly refused with its draft intact.
    const noticeSeen = await waitFor(
      async () => (await page.locator("body").innerText()).includes("already being submitted"),
      3_000,
      150,
    );
    const afterBurst = await composerState(page);
    receipt.checks.burstNoticeSeen = noticeSeen;
    receipt.checks.composerAfterBurst = afterBurst;
    const refused = afterBurst.text === SECOND;
    receipt.checks.secondRefusedWhileSubmitting = refused;
    if (refused) {
      assert.ok(noticeSeen, "a refused second Enter is announced, not silently dropped");
    }
    const arrived = await stub.waitForRequests(1, 120_000);
    assert.ok(arrived.arrived >= 1, "the first turn reached the provider");
    if (refused) {
      // The operator sends it again once the first submission is confirmed:
      // during the running turn it must queue behind it.
      await waitFor(async () => (await page.locator('[data-testid="v4-stop"]').count()) > 0, 20_000);
      const editable = page
        .locator('[data-testid="v4-composer"] [contenteditable="true"], [data-testid="v4-composer"] textarea')
        .first();
      receipt.checks.composerBeforeResend = await composerState(page);
      await editable.click({ timeout: 10_000 });
      await page.keyboard.press("Enter");
      const queued = await waitFor(async () => (await queueSnapshot(page)).items.length >= 1, 20_000);
      receipt.checks.resendQueuedBehindTurn = queued;
      receipt.checks.resendQueueItem = (await queueSnapshot(page)).items[0] ?? null;
      // The first message's attachment chip stays visible only while that
      // submission is unconfirmed; it must not ride along with the resend.
      assert.equal(receipt.checks.composerBeforeResend.attachments, 0, "the first message's attachment is gone before the resend");
      assert.ok((receipt.checks.resendQueueItem?.attachmentCount ?? -1) <= 0, "the resent queue item carries no attachment");
      assert.ok(queued, "the resent message queues behind the running turn");
    }
    await sleep(3_000);
    receipt.checks.secondBeforeRelease = deliveriesOf(stub, SECOND);
    assert.equal(receipt.checks.secondBeforeRelease, 0, "the second send does not preempt the first turn");
    stub.state.release();
    const both = await waitFor(async () => deliveriesOf(stub, SECOND) >= 1, 90_000);
    receipt.checks.secondDelivered = both;
    await waitFor(async () => (await page.locator('[data-testid="v4-stop"]').count()) === 0, 60_000);
    await sleep(8_000);
    receipt.checks.firstDeliveries = deliveriesOf(stub, FIRST);
    receipt.checks.secondDeliveries = deliveriesOf(stub, SECOND);
    const occ = (needle) =>
      stub.state.requests
        .filter((r) => isAgentTurn(r) && (r.body ?? "").includes(needle))
        .map((r) => (r.body.match(new RegExp(needle, "g")) ?? []).length);
    receipt.checks.firstOccurrencesPerTurn = occ(FIRST);
    receipt.checks.secondOccurrencesPerTurn = occ(SECOND);
    receipt.checks.firstBubbles = await page.locator("[data-v4-user-input-bubble]", { hasText: FIRST }).count();
    receipt.checks.secondBubbles = await page.locator("[data-v4-user-input-bubble]", { hasText: SECOND }).count();
    const deliveringTurn = (needle) => stub.state.requests.find((r) => isAgentTurn(r) && lastUserText(r).includes(needle));
    receipt.checks.attachmentWithFirst = (deliveringTurn(FIRST)?.body ?? "").includes("T-861 burst attachment");
    const secondTurn = deliveringTurn(SECOND)?.body ?? "";
    receipt.checks.attachmentCountInSecondTurn = (secondTurn.match(/T-861 burst attachment/g) ?? []).length;
    receipt.checks.queueAfter = await queueSnapshot(page);
    receipt.checks.composerAfter = await composerState(page);
    assert.ok(both, "the second send is delivered after the first turn");
    assert.equal(receipt.checks.firstDeliveries, 1, "the first message is delivered exactly once");
    assert.equal(receipt.checks.secondDeliveries, 1, "the second message is delivered exactly once");
    assert.ok(receipt.checks.firstOccurrencesPerTurn.every((n) => n === 1), "the first message is never duplicated in history");
    assert.ok(receipt.checks.secondOccurrencesPerTurn.every((n) => n === 1), "the second message is never duplicated in history");
    assert.equal(receipt.checks.firstBubbles, 1, "one transcript bubble for the first message");
    assert.equal(receipt.checks.secondBubbles, 1, "one transcript bubble for the second message");
    assert.ok(receipt.checks.attachmentWithFirst, "the attachment travels with the first message");
    assert.ok(receipt.checks.attachmentCountInSecondTurn <= 1, "the attachment is not re-attached to the second message");
    assert.equal(receipt.checks.queueAfter.items.length, 0, "nothing is left stranded in the queue");
    assert.equal(receipt.checks.composerAfter.text, "", "the composer is empty");
    await page.screenshot({ path: path.join(outDir, "t861-burst.png") }).catch(() => undefined);
    receipt.ok = true;
  } catch (error) {
    receipt.error = String(error?.stack ?? error).slice(0, 2_000);
    throw error;
  } finally {
    receipt.requests = stub.state.requests.map((r) => ({
      at: r.at, bytes: r.bytes, agentTurn: isAgentTurn(r), lastUser: lastUserText(r).slice(0, 80),
    }));
    for (const r of stub.state.requests) delete r.body;
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    await shutdown(handle).catch(() => undefined);
    killTree(handle.pid);
    stub.server.close();
  }
}

main().then(
  () => console.log("PASS T-861 packaged draft promotion burst: two quick sends: the second is admitted or visibly refused with its draft kept; each delivered exactly once, in order, nothing stranded"),
  (error) => {
    console.error(`FAIL T-861 packaged draft promotion burst: ${error?.message ?? error}`);
    process.exitCode = 1;
  },
);
