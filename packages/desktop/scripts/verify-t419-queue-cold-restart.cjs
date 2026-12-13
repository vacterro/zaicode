// T-419 packaged cold-restart acceptance: durable conversation queue + attachments.
//
//   node packages/desktop/scripts/verify-t419-queue-cold-restart.cjs [ZAICODE.exe] [--receipt FILE] [--out DIR]
//
// The ticket's hard gate, and the reason this script exists instead of a unit
// test: a queue that survives only inside the process proves nothing about the
// defect being fixed. The original bug was that a restart DELETED admitted rows.
// So this runs the real packaged desktop on a throw-away profile, admits real
// messages with real attached files, kills the app, starts it again, and then
//    1. reads the durable ledger straight out of the profile's own SQLite file,
//    2. reads every attachment back after the ORIGINAL source files are gone,
//    3. restarts a second time to prove recovery is not cumulative (no
//       duplicates, no reordering),
// and only then drains the queue and checks the turns.
//
// A model turn must actually hold while items are queued, otherwise "queue"
// degrades to "send". The profile therefore points at a local stub provider
// (openai chat-completions, SSE) that stalls until this script releases it.
//
// Never touches the operator's profile: own throw-away profile, own data dir,
// own workspace folder, and it kills only the process tree it started (by PID).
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
  option("--receipt") ?? path.join(path.dirname(executablePath), "t419-cold-restart.json");
const outDir = option("--out") ?? path.join(path.dirname(executablePath), "t419-cold-restart");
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
      "t419-stub": {
        id: "t419-stub",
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

// ── main ───────────────────────────────────────────────────────────────────
async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const result = {
    schema: "zaicode-t419-cold-restart/1",
    at: new Date().toISOString(),
    identity: {},
    checks: {},
    profile: null,
    workstream: { a: {}, b: {}, c: {} },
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
  result.checks.revisionMatchesWorkspaceHead =
    underTest.metadata?.sourceRevision === result.identity.workspaceHead;

  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t419-"));
  const disposableWorkspace = path.join(profile, "workspace");
  fs.mkdirSync(disposableWorkspace, { recursive: true });
  fs.writeFileSync(path.join(disposableWorkspace, "README.md"), "T-419 disposable workspace\n");
  result.profile = profile;
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));

  const stub = await startStubProvider();
  const configFile = writeStubProviderConfig(profile, stub.state.baseUrl);
  result.stub = { baseUrl: stub.state.baseUrl, configFile };

  // Four distinct real files; the sources are deleted before the restart so a
  // recovered item that still points at them is provably broken (TEST-06).
  const sourceDir = path.join(profile, "sources");
  fs.mkdirSync(sourceDir, { recursive: true });
  const sources = [1, 2, 3, 4].map((index) => {
    const file = path.join(sourceDir, `t419-attachment-${index}.txt`);
    const body = `T-419 attachment ${index}\n${"payload-".repeat(40)}\n${index}\n`;
    fs.writeFileSync(file, body);
    return { file, name: path.basename(file), bytes: Buffer.byteLength(body), sha256: sha256File(file) };
  });
  result.sources = sources.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }));

  const handoff = { app: null, pid: 0 };
  try {
    // ---- run 1: admit the queue behind a held turn ------------------------
    const first = await openApp(profile, disposableWorkspace);
    handoff.app = first.app;
    handoff.pid = first.pid;
    result.pageErrors = first.pageErrors;
    result.consoleErrors = first.consoleErrors;
    const page = first.page;
    result.checks.composerPresent = await ensureComposer(page);
    assert.ok(result.checks.composerPresent, "the packaged composer mounts on the throw-away workspace");

    // The first message starts a turn the stub holds open; the other four must
    // therefore land in the queue rather than starting turns of their own.
    const primer = await sendMessage(page, "T-419 hold this turn open");
    result.workstream.a.primer = primer;
    result.checks.turnStarted = primer.sent;
    const held = await stub.waitForRequests(1, 120_000);
    result.workstream.a.primerArrived = held;
    result.checks.turnReachedProvider = held.arrived >= 1;
    if (!result.checks.turnReachedProvider) {
      result.limits.push(
        "the packaged app never called the stub provider, so no long turn could hold the composer: " +
          `${JSON.stringify(primer)}`,
      );
    }

    const admissions = [];
    for (const [index, source] of sources.entries()) {
      const attach = await attachFile(page, source.file);
      const sent = await sendMessage(page, `T-419 queued message ${index + 1}`);
      admissions.push({ index: index + 1, attach, sent });
      await sleep(900);
    }
    result.workstream.a.admissions = admissions;
    const visibleQueue = await queueSnapshot(page);
    result.workstream.a.queueAfterAdmission = visibleQueue;
    result.checks.queueVisibleBeforeRestart = visibleQueue.items.length >= 1;
    await page.screenshot({ path: path.join(outDir, "01-queue-admitted.png") }).catch(() => undefined);

    // ---- pause the queue the way an operator does: Stop while the held turn
    // runs. Stop persists the pause fact (session_entry v4/queue_state), so the
    // recovered queue must come back STOPPED rather than draining itself before
    // the operator can inspect it. This is TEST-21, and it is also what makes
    // the restart observation below meaningful: without it a correctly working
    // auto-drain would consume the queue during the restart and the script
    // would measure "recovery" on an already-empty queue.
    const stopButton = page.locator('[data-testid="v4-stop"]').first();
    const stopVisible = (await stopButton.count()) > 0;
    if (stopVisible) {
      await stopButton.click({ timeout: 10_000 }).catch(() => undefined);
      await sleep(2_500);
    }
    const pausedAfterStop = await queueSnapshot(page);
    result.workstream.a.pauseAttempt = {
      stopVisible,
      autoDrainAfterStop: pausedAfterStop.autoDrain,
      pausedBanner: pausedAfterStop.paused,
      itemsAfterStop: pausedAfterStop.items.length,
    };
    result.checks.queuePausedBeforeRestart =
      pausedAfterStop.autoDrain === "false" && pausedAfterStop.items.length >= 1;

    // Wait for the ledger to settle: admission is ACKed only after the row is
    // durable, so retrying briefly is honest, not a flake.
    const dbPath = findDbFile(profile);
    result.workstream.a.dbPath = dbPath;
    result.checks.ledgerFound = Boolean(dbPath);
    assert.ok(dbPath, "the run wrote a session ledger inside its own throw-away profile");
    let beforeRestart = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      beforeRestart = readLedger(dbPath);
      if (beforeRestart.rows.some((row) => row.status === "admitted")) break;
      await sleep(1_000);
    }
    const admittedBefore = beforeRestart.rows.filter((row) => row.status === "admitted");
    result.workstream.a.ledgerBeforeRestart = {
      sessions: beforeRestart.sessions,
      admittedCount: admittedBefore.length,
      rows: beforeRestart.rows.map((row) => ({
        id: row.id,
        status: row.status,
        statusReason: row.status_reason,
        admittedSequence: row.admitted_sequence,
        delivery: row.delivery,
        kind: row.kind,
        attachmentCount: attachmentsOf(row).length,
      })),
    };
    result.checks.admittedInputsDurable = admittedBefore.length >= 1;
    if (!result.checks.admittedInputsDurable) {
      // Nothing durable was admitted: every later check would be vacuously true
      // or misleadingly false. Stop here and report the surface facts instead.
      await page.screenshot({ path: path.join(outDir, "01-no-admission.png") }).catch(() => undefined);
      result.limits.push(
        "no admitted input reached the ledger, so restart recovery could not be observed; " +
          `composer=${JSON.stringify(result.checks.composerPresent)} primer=${JSON.stringify(primer)} ` +
          `admissions=${JSON.stringify(admissions)} queue=${JSON.stringify(visibleQueue)}`,
      );
      throw new Error("T-419 acceptance could not admit a queued input on this build");
    }
    const durableAttachments = admittedBefore.flatMap((row) => attachmentsOf(row));
    result.workstream.b.admittedAttachments = durableAttachments.map((ref) => ({
      ref: ref.ref,
      fileName: ref.fileName,
      bytes: ref.bytes,
      sha256: ref.sha256 ?? null,
    }));
    result.checks.attachmentRefsAreDurable = durableAttachments.every(
      (ref) => typeof ref.ref === "string" && ref.ref.startsWith("zcode-artifact://"),
    );

    // ---- kill, then delete the original files ----------------------------
    await shutdown(handoff);
    handoff.app = null;
    handoff.pid = 0;
    const deletedSources = sources.map(({ file }) => {
      fs.rmSync(file, { force: true });
      return { file, stillExists: fs.existsSync(file) };
    });
    result.workstream.b.sourcesDeleted = deletedSources;
    result.checks.originalSourcesDeleted = deletedSources.every((entry) => !entry.stillExists);
    stub.state.holdNext = true;

    // ---- run 2: cold restart, then verify recovery -----------------------
    const second = await openApp(profile, disposableWorkspace);
    handoff.app = second.app;
    handoff.pid = second.pid;
    const page2 = second.page;
    // Resume the SAME session the queue was admitted into; a fresh session
    // would have no ledger rows and would make the restart check meaningless.
    const targetSessionId = sessionIdOf(admittedBefore);
    const resumedSelector = await resumeOriginalSession(page2, targetSessionId);
    result.workstream.a.targetSessionId = targetSessionId;
    result.workstream.a.resumeSelectorAfterRestart = resumedSelector;
    result.checks.originalSessionReopened = Boolean(resumedSelector);
    result.checks.composerAfterRestart = await ensureComposer(page2);
    await sleep(5_000);
    const recovered = await queueSnapshot(page2);
    result.workstream.a.queueAfterRestart = recovered;
    result.checks.queueSurvivesRestart = recovered.items.length >= admittedBefore.length;
    result.checks.queueOrderAfterRestart =
      recovered.items.length < 2 ||
      recovered.items.every((item, index) => item.index === index);
    await page2.screenshot({ path: path.join(outDir, "02-after-restart.png") }).catch(() => undefined);

    const afterRestart = readLedger(dbPath);
    const stillAdmitted = afterRestart.rows.filter((row) => row.status === "admitted");
    result.workstream.a.ledgerAfterRestart = {
      admittedCount: stillAdmitted.length,
      discarded: afterRestart.rows.filter((row) => row.status === "discarded").length,
      discardedSessionResumed: afterRestart.rows.filter(
        (row) => row.status === "discarded" && row.status_reason === "session_resumed",
      ).length,
    };
    result.checks.noSilentDiscardOnRestart =
      result.workstream.a.ledgerAfterRestart.discardedSessionResumed === 0;
    result.checks.admittedCountPreserved = stillAdmitted.length === admittedBefore.length;

    // Attachments: every committed ref must still resolve and still match its
    // recorded digest, with the original source files already gone.
    const root = artifactsRoot(profile);
    result.workstream.b.artifactsRoot = root;
    const attachmentReadback = stillAdmitted.flatMap((row) =>
      attachmentsOf(row).map((ref) => {
        const file = root ? artifactPath(root, ref.ref) : null;
        const exists = Boolean(file && fs.existsSync(file));
        const decoded = exists ? decodeArtifactAttachment(file) : null;
        return {
          queueItemId: row.id,
          fileName: ref.fileName,
          ref: ref.ref,
          expectedSha256: ref.sha256 ?? null,
          resolved: file,
          exists,
          // Compare the attachment's own bytes, not the wrapping data-URL text.
          actualSha256: decoded ? sha256Bytes(decoded) : exists ? sha256File(file) : null,
          bytes: decoded ? decoded.byteLength : exists ? fs.statSync(file).size : null,
          storedBytes: exists ? fs.statSync(file).size : null,
        };
      }),
    );
    result.workstream.b.attachmentReadback = attachmentReadback;
    result.checks.attachmentsReadableAfterSourceDeleted =
      attachmentReadback.length > 0 && attachmentReadback.every((entry) => entry.exists);
    result.checks.attachmentDigestsMatch =
      attachmentReadback.every(
        (entry) => !entry.expectedSha256 || entry.expectedSha256 === `sha256:${entry.actualSha256}`,
      );

    // ---- run 2 ends, run 3: a second restart must not duplicate ----------
    await shutdown(handoff);
    handoff.app = null;
    handoff.pid = 0;
    const third = await openApp(profile, disposableWorkspace);
    handoff.app = third.app;
    handoff.pid = third.pid;
    const page3 = third.page;
    // Same session again: comparing a fresh session's empty queue against the
    // recovered one would pass while proving nothing.
    await resumeOriginalSession(page3, targetSessionId);
    await ensureComposer(page3);
    await sleep(3_000);
    const afterSecond = await queueSnapshot(page3);
    result.workstream.c.queueAfterSecondRestart = afterSecond;
    result.checks.secondRestartStable =
      afterSecond.items.length === recovered.items.length &&
      afterSecond.items.map((item) => item.id).join("|") ===
        recovered.items.map((item) => item.id).join("|");
    await page3.screenshot({ path: path.join(outDir, "03-second-restart.png") }).catch(() => undefined);

    const finalLedger = readLedger(dbPath);
    result.workstream.c.ledgerAfterSecondRestart = {
      admitted: finalLedger.rows.filter((row) => row.status === "admitted").length,
      discarded: finalLedger.rows.filter((row) => row.status === "discarded").length,
    };
    result.checks.noDuplicateAdmission = finalLedger.rows.length === afterRestart.rows.length;
    // The primer is startNow and was legitimately promoted before the restart;
    // only the QUEUED rows must still be unpromoted before the drain begins.
    const promotedQueued = finalLedger.rows.filter(
      (row) => row.status === "promoted" && row.delivery !== "startNow",
    );
    result.workstream.c.promotedQueuedBeforeDrain = promotedQueued.map((row) => row.id);
    result.checks.turnsNotWrittenBeforePromotion = promotedQueued.length === 0;

    // ---- drain: release the stub and let the queue run -------------------
    // The user turn after recovery travels the ordinary path: unpause, then let
    // the drain consume in ledger order. Nothing here re-authorizes anything.
    stub.state.release();
    const resume = page3.locator('[data-testid="v4-queue-resume"]').first();
    if ((await resume.count()) > 0) {
      await resume.click({ timeout: 10_000 }).catch(() => undefined);
      await sleep(2_000);
    }
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const now = readLedger(dbPath);
      if (now.rows.every((row) => row.status !== "admitted")) break;
      stub.state.release();
      await sleep(2_000);
    }
    const drained = readLedger(dbPath);
    result.workstream.c.ledgerAfterDrain = {
      rows: drained.rows.map((row) => ({ id: row.id, status: row.status, promotedMessageId: row.promoted_message_id })),
    };
    const promoted = drained.rows.filter((row) => row.status === "promoted");
    const promotedQueuedAfterDrain = promoted.filter((row) => row.delivery !== "startNow");
    // Every queued row that survived the two restarts must have run exactly once.
    result.workstream.c.promotedQueuedAfterDrain = promotedQueuedAfterDrain.length;
    result.checks.queueDrained = promotedQueuedAfterDrain.length >= admittedBefore.length;
    result.checks.noPromotedItemRestoredAsNew =
      new Set(promoted.map((row) => row.promoted_message_id)).size === promoted.length &&
      promoted.every((row) => Boolean(row.promoted_message_id));
    await page3.screenshot({ path: path.join(outDir, "04-after-drain.png") }).catch(() => undefined);

    // ---- app log: recovery must be visible, discarding must not ----------
    const logs = readAppLogs(profile);
    const cliEvents = readCliEvents(profile);
    result.logs = { dir: logs.dir, files: logs.files, cliDir: cliEvents.dir, cliFiles: cliEvents.files };
    const telemetryText = `${logs.text}\n${cliEvents.text}`;
    result.telemetry = {
      recoveredSteerInput: (telemetryText.match(/recoveredSteerInput/g) ?? []).length,
      resumeRecoveredEvent: (telemetryText.match(/session_input\.resume_recovered/g) ?? []).length,
      sessionResumedDiscard: (telemetryText.match(/session_resumed/g) ?? []).length,
      queueRestoredPaused: (telemetryText.match(/queueRestoredPaused/g) ?? []).length,
    };
    // Recovery must be observable, not merely assumed: the resume path either
    // logged a replay or the ledger would not have kept the rows.
    result.checks.recoveryObserved =
      result.telemetry.recoveredSteerInput > 0 || result.telemetry.resumeRecoveredEvent > 0;
    result.checks.noSessionResumedDiscardInLogs = result.telemetry.sessionResumedDiscard === 0;
    result.checks.noFatalConsoleErrors = second.consoleErrors
      .concat(third.consoleErrors)
      .filter((text) => FATAL_CONSOLE.test(text)).length === 0;
    result.pageErrors = first.pageErrors.concat(second.pageErrors, third.pageErrors).slice(0, 5);
    result.consoleErrors = second.consoleErrors.concat(third.consoleErrors).slice(0, 5);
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
        workstream: result.workstream,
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
  console.error(`[t419-cold-restart] ${error?.stack ?? error}`);
  process.exitCode = 1;
});
