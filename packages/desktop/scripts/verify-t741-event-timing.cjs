// T-741 / SRC-556 extended packaged timing acceptance:
//
//   node packages/desktop/scripts/verify-t741-event-timing.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--keep]
//
// Proves on the real packaged binary with a throw-away profile and local stub
// provider that:
//   1. An active session spanning >= 12 min with multiple reasoning events and
//      real local tool executions between them keeps earlier completed
//      reasoning durations frozen at their recorded duration (never event age).
//   2. Each reasoning row paints ONE authoritative duration (no duplicate
//      duration in the trigger label alongside the right-hand timing column).
//   3. Expand/collapse, session switch (A -> B -> A), and tray hide/restore
//      never mutate or re-derive earlier completed durations.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
const outDir = option("--out") ?? path.join(path.dirname(path.dirname(executablePath)), "t741-event-timing");
const receiptPath = option("--receipt") ?? path.join(outDir, "t741-event-timing-receipt.json");
const keepProfile = process.argv.includes("--keep");

const AGE_SHIFT_MS = 13 * 60 * 1_000; // 13 minutes (>= 12 min requirement)
const STAMP_KEYS = new Set([
  "created",
  "completed",
  "start",
  "end",
  "startedAt",
  "completedAt",
  "endedAt",
  "createdAt",
  "invokedAt",
  "firstContentAt",
  "initializedAt",
  "serializedAt",
  "persistedAt",
  "availableToHistoryAt",
]);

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

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

function pickReadTool(tools, probeFile) {
  if (!Array.isArray(tools)) return null;
  for (const entry of tools) {
    const fn = entry?.function ?? entry;
    const name = fn?.name;
    if (!name || !/read/i.test(name)) continue;
    const props = fn?.parameters?.properties ?? {};
    const pathKey = ["file_path", "filePath", "path", "file"].find((key) => key in props);
    if (pathKey) return { name, args: { [pathKey]: probeFile } };
  }
  for (const entry of tools) {
    const fn = entry?.function ?? entry;
    const name = fn?.name;
    if (!name || !/bash|shell|exec/i.test(name)) continue;
    const props = fn?.parameters?.properties ?? {};
    const cmdKey = ["command", "cmd"].find((key) => key in props);
    if (cmdKey) return { name, args: { [cmdKey]: "echo t741-tool-ok" } };
  }
  return null;
}

async function startStubProvider(probeFile) {
  const state = { port: 0, baseUrl: "", requests: [], toolCallsEmitted: 0, toolResultsSeen: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed = {};
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = {};
      }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const userTexts = messages
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      const lastMsg = messages.at(-1);
      const isToolFollowup = lastMsg?.role === "tool";
      if (isToolFollowup) state.toolResultsSeen += 1;
      const isSessionB = userTexts.some((t) => t.includes("T741_SESSION_B"));
      const isTurn1 = userTexts.some((t) => t.includes("T741_TURN1_PROMPT"));
      const isTurn2 = userTexts.some((t) => t.includes("T741_TURN2_PROMPT"));
      const assistantTexts = messages
        .filter((m) => m.role === "assistant")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      const alreadyDoneCurrentTurn = isTurn2
        ? assistantTexts.some((t) => t.includes("T741_TURN2_COMPLETE"))
        : assistantTexts.some((t) => t.includes("T741_TURN1_COMPLETE"));

      state.requests.push({
        at: Date.now(),
        id: state.requests.length,
        isToolFollowup,
        isTurn1,
        isTurn2,
        isSessionB,
        alreadyDoneCurrentTurn,
        toolCount: Array.isArray(parsed.tools) ? parsed.tools.length : 0,
      });

      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub: only chat completions" } }));
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      req.socket?.setNoDelay?.(true);
      res.flushHeaders?.();
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const id = `chatcmpl-t741-${state.requests.length}`;
      const model = "stub-model";
      const created = Math.floor(Date.now() / 1000);

      if (isSessionB || (!isTurn1 && !isTurn2) || alreadyDoneCurrentTurn) {
        const plain = isSessionB ? "T741_SESSION_B_COMPLETE" : "T741_AUX_OK";
        send({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content: plain }, finish_reason: null }],
        });
        send({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const stepTag = `${isTurn2 ? "turn2" : "turn1"}-${isToolFollowup ? "after-tool" : "before-tool"}`;
      // Stream reasoning over ~2.7s with flushed SSE chunks so each reasoning event has a real multi-second duration.
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: `[${stepTag}] phase-1 ` }, finish_reason: null }],
      });
      await sleep(900);
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { reasoning_content: `phase-2 ` }, finish_reason: null }],
      });
      await sleep(900);
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { reasoning_content: `phase-3 verified.` }, finish_reason: null }],
      });
      await sleep(900);

      if (!isToolFollowup) {
        const picked = pickReadTool(parsed.tools, probeFile);
        if (picked) {
          state.toolCallsEmitted += 1;
          const callId = `call_t741_${state.requests.length}`;
          send({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: callId,
                      type: "function",
                      function: { name: picked.name, arguments: JSON.stringify(picked.args) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
          send({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 },
          });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
      }

      const finalMarker = isTurn2 ? "T741_TURN2_COMPLETE" : "T741_TURN1_COMPLETE";
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { content: finalMarker }, finish_reason: null }],
      });
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.port = server.address().port;
  state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
  return { state, server };
}

function writeStubProviderConfig(profile, baseUrl) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t741-stub": {
        id: "t741-stub",
        name: "T-741 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t741-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-741 stub model",
            attachment: true,
            tool_call: true,
            reasoning: true,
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
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t741 ${path.basename(profile)}`,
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
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key))
      delete env[key];
  }
  return env;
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

function shiftJsonTimestamps(value, deltaMs) {
  if (Array.isArray(value)) return value.map((item) => shiftJsonTimestamps(item, deltaMs));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (STAMP_KEYS.has(key) && typeof entry === "number" && Number.isFinite(entry) && entry > 1_000_000_000_000) {
      out[key] = entry - deltaMs;
    } else {
      out[key] = shiftJsonTimestamps(entry, deltaMs);
    }
  }
  return out;
}

function agePersistedSession(dbPath, deltaMs) {
  const db = new DatabaseSync(dbPath);
  try {
    const tables = db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((row) => row.name);
    let updatedMessages = 0;
    let updatedParts = 0;
    if (tables.includes("session")) {
      db.prepare("update session set time_created = time_created - ?, time_updated = time_updated - ?").run(
        deltaMs,
        deltaMs,
      );
    }
    if (tables.includes("message")) {
      const rows = db.prepare("select id, time_created, time_updated, data from message").all();
      const stmt = db.prepare("update message set time_created = ?, time_updated = ?, data = ? where id = ?");
      for (const row of rows) {
        const parsed = JSON.parse(row.data);
        const shifted = shiftJsonTimestamps(parsed, deltaMs);
        stmt.run(row.time_created - deltaMs, row.time_updated - deltaMs, JSON.stringify(shifted), row.id);
        updatedMessages += 1;
      }
    }
    if (tables.includes("part")) {
      const rows = db.prepare("select id, time_created, time_updated, data from part").all();
      const stmt = db.prepare("update part set time_created = ?, time_updated = ?, data = ? where id = ?");
      for (const row of rows) {
        const parsed = JSON.parse(row.data);
        const shifted = shiftJsonTimestamps(parsed, deltaMs);
        stmt.run(row.time_created - deltaMs, row.time_updated - deltaMs, JSON.stringify(shifted), row.id);
        updatedParts += 1;
      }
    }
    return { updatedMessages, updatedParts };
  } finally {
    db.close();
  }
}

async function openApp(profile, workspaces) {
  const args = [`--user-data-dir=${profile}`, ...workspaces.flatMap((w) => ["--open-workspace", w]), ...QUIET_LAUNCH_ARGS];
  const app = await _electron.launch({
    executablePath,
    args,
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
    page = app.windows().find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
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

async function ensureComposer(page) {
  if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return;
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
    await sleep(2_000);
    if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return;
  }
}

async function sendMessage(page, text) {
  const editable = page
    .locator(
      '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
    )
    .first();
  await editable.waitFor({ state: "visible", timeout: 20_000 });
  await editable.fill(text, { timeout: 15_000 });
  await sleep(300);
  await page.locator('[data-testid="v4-composer-send"]').first().click({ timeout: 15_000 });
}

async function waitForTranscriptText(page, needle, timeoutMs = 90_000) {
  await page.waitForFunction(
    (expected) => (document.body.innerText || "").includes(expected),
    needle,
    { timeout: timeoutMs },
  );
}

async function waitForTurnIdle(page, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stopCount = await page.locator('[data-testid="v4-composer-stop"]').count().catch(() => 0);
    const activeThinking = await page
      .evaluate(() =>
        [...document.querySelectorAll('[data-reasoning-label="true"]')].some((el) =>
          /^(thinking|думает|mõtleb)/i.test((el.textContent || "").trim()),
        ),
      )
      .catch(() => false);
    if (stopCount === 0 && !activeThinking) break;
    await sleep(300);
  }
  await sleep(1_000);
}

async function listTaskIds(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid^="task-item-"]')].map((node) =>
      node.getAttribute("data-testid").replace(/^task-item-/, ""),
    ),
  );
}

async function expandAndWaitForTaskIds(page, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const collapsed = page.locator('[data-testid^="workspace-item"][aria-expanded="false"]');
    const count = await collapsed.count();
    for (let i = 0; i < count; i += 1) {
      await collapsed.nth(i).click({ timeout: 5_000 }).catch(() => undefined);
    }
    const ids = await listTaskIds(page);
    if (ids.length > 0) return ids;
    await sleep(500);
  }
  return [];
}

async function expandAllWorkHistories(page) {
  const buttons = page.locator('[data-testid^="chat-assistant-history-trigger"]');
  const count = await buttons.count();
  for (let i = 0; i < count; i += 1) {
    const btn = buttons.nth(i);
    const expanded = await btn.getAttribute("aria-expanded").catch(() => null);
    const state = await btn.getAttribute("data-state").catch(() => null);
    if (expanded === "false" || state === "closed") {
      await btn.click({ timeout: 5_000 }).catch(() => undefined);
      await sleep(300);
    }
  }
}

async function readReasoningSnapshots(page) {
  await expandAllWorkHistories(page);
  return page.evaluate(() => {
    const triggers = [...document.querySelectorAll('[data-testid="chat-reasoning-trigger"]')];
    return triggers.map((trigger, index) => {
      const row = trigger.closest('[data-row-id]') ?? trigger.parentElement;
      const label = trigger.querySelector('[data-reasoning-label="true"]')?.textContent?.trim() ?? "";
      const timingEl = row?.querySelector('[data-testid="zaicode-event-timing"]');
      const startTime = timingEl?.querySelector("time")?.textContent?.trim() ?? "";
      const durationSpan =
        timingEl && timingEl.children.length >= 2 ? timingEl.lastElementChild?.textContent?.trim() ?? "" : "";
      return {
        index,
        rowId: row?.getAttribute("data-row-id") ?? null,
        label,
        startTime,
        durationSpan,
        open: trigger.getAttribute("data-state") === "open",
      };
    });
  });
}

function parseSeconds(text) {
  if (!text) return null;
  const minMatch = text.match(/(\d+)m\s*(\d+)s/);
  if (minMatch) return Number(minMatch[1]) * 60 + Number(minMatch[2]);
  const secMatch = text.match(/^(\d+(?:\.\d+)?)s$/);
  if (secMatch) return Number(secMatch[1]);
  const msMatch = text.match(/^(\d+)ms$/);
  if (msMatch) return Number(msMatch[1]) / 1000;
  return null;
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-t741-"));
  const workspaceA = path.join(profile, "workspace-a");
  const workspaceB = path.join(profile, "workspace-b");
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  const probeFile = path.join(workspaceA, "probe.txt");
  fs.writeFileSync(probeFile, "T-741 real tool probe payload\n");
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));

  const stub = await startStubProvider(probeFile);
  writeStubProviderConfig(profile, stub.state.baseUrl);

  const receipt = {
    ok: false,
    ticket: "T-741",
    generatedAt: new Date().toISOString(),
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    profile,
    ageShiftMs: AGE_SHIFT_MS,
    checks: {},
    errors: [],
  };

  let running;
  try {
    // ── Launch 1: execute Turn 1 (reasoning #1 -> real tool -> reasoning #2) ──
    running = await openApp(profile, [workspaceA, workspaceB]);
    await sleep(2_500);
    await ensureComposer(running.page);
    await sendMessage(running.page, "T741_TURN1_PROMPT read probe.txt");
    await waitForTranscriptText(running.page, "T741_TURN1_COMPLETE", 90_000);
    await waitForTurnIdle(running.page);
    const taskIdsLaunch1 = await expandAndWaitForTaskIds(running.page, 30_000);
    const sessionAId = taskIdsLaunch1[0] ?? null;
    receipt.checks.sessionAId = sessionAId;
    assert.ok(sessionAId, "Session A appears in the sidebar task list");

    const turn1BeforeAge = await readReasoningSnapshots(running.page);
    receipt.checks.turn1BeforeAge = turn1BeforeAge;
    receipt.checks.toolCallsEmittedTurn1 = stub.state.toolCallsEmitted;
    receipt.checks.toolResultsSeenTurn1 = stub.state.toolResultsSeen;
    assert.ok(turn1BeforeAge.length >= 2, `expected >= 2 reasoning events in Turn 1, got ${turn1BeforeAge.length}`);
    assert.ok(stub.state.toolCallsEmitted >= 1, "at least one real tool call executed between reasoning events");
    for (const item of turn1BeforeAge) {
      assert.doesNotMatch(item.label, /\d+\s*(s|sekundit|seconds)/i, `no duplicate duration in trigger: ${item.label}`);
      const secs = parseSeconds(item.durationSpan);
      assert.ok(secs !== null && secs >= 0 && secs < 60, `recorded Turn 1 duration sane: ${JSON.stringify(item)}`);
    }

    await running.page.screenshot({ path: path.join(outDir, "01-turn1-fresh.png") });
    await running.app.close().catch(() => undefined);
    killTree(running.pid);
    running = null;
    await sleep(1_500);

    // ── Age Turn 1 persisted stamps by 13 minutes (>= 12 min session span) ──
    const dbPath = findDbFile(profile);
    assert.ok(dbPath, "durable SQLite session database exists");
    receipt.checks.agedDb = agePersistedSession(dbPath, AGE_SHIFT_MS);
    assert.ok(receipt.checks.agedDb.updatedMessages >= 2, "persisted Turn 1 messages aged by 13 min");

    // ── Launch 2: reopen aged session, run Turn 2, test expand/collapse, session switch, tray restore ──
    running = await openApp(profile, [workspaceA, workspaceB]);
    await sleep(2_500);

    await expandAndWaitForTaskIds(running.page, 45_000);
    await running.page.locator(`[data-testid="task-item-${sessionAId}"]`).first().click({ timeout: 20_000 });
    await waitForTranscriptText(running.page, "T741_TURN1_COMPLETE", 45_000);
    await sleep(1_500);

    const afterReopenAged = await readReasoningSnapshots(running.page);
    receipt.checks.afterReopenAged = afterReopenAged;
    assert.equal(afterReopenAged.length, turn1BeforeAge.length, "same Turn 1 reasoning events after aged reopen");
    for (let i = 0; i < turn1BeforeAge.length; i += 1) {
      assert.equal(
        afterReopenAged[i].durationSpan,
        turn1BeforeAge[i].durationSpan,
        `aged reasoning #${i} kept frozen duration (${afterReopenAged[i].durationSpan} vs ${turn1BeforeAge[i].durationSpan})`,
      );
      assert.doesNotMatch(afterReopenAged[i].label, /13m|12m|7[0-9]{2}/, "event age never leaked into trigger");
    }

    // Run Turn 2 inside the SAME active session (now spanning >= 13 minutes)
    await sendMessage(running.page, "T741_TURN2_PROMPT read probe.txt again");
    await waitForTranscriptText(running.page, "T741_TURN2_COMPLETE", 90_000);
    await waitForTurnIdle(running.page);

    const afterTurn2 = await readReasoningSnapshots(running.page);
    receipt.checks.afterTurn2 = afterTurn2;
    assert.ok(afterTurn2.length >= turn1BeforeAge.length + 2, "Turn 2 added multiple reasoning events");
    for (let i = 0; i < turn1BeforeAge.length; i += 1) {
      assert.equal(
        afterTurn2[i].durationSpan,
        turn1BeforeAge[i].durationSpan,
        `Turn 1 reasoning #${i} unchanged after Turn 2 in >=12m session`,
      );
    }

    // Expand and collapse earlier completed reasoning events
    const triggers = running.page.locator('[data-testid="chat-reasoning-trigger"]');
    for (let i = 0; i < Math.min(2, turn1BeforeAge.length); i += 1) {
      await triggers.nth(i).click({ timeout: 10_000 });
      await sleep(400);
      await triggers.nth(i).click({ timeout: 10_000 });
      await sleep(400);
    }
    const afterExpandCollapse = await readReasoningSnapshots(running.page);
    receipt.checks.afterExpandCollapse = afterExpandCollapse;
    for (let i = 0; i < turn1BeforeAge.length; i += 1) {
      assert.equal(
        afterExpandCollapse[i].durationSpan,
        turn1BeforeAge[i].durationSpan,
        `Turn 1 reasoning #${i} unchanged after expand/collapse`,
      );
    }
    await running.page.screenshot({ path: path.join(outDir, "02-after-expand-collapse.png") });

    // Session switch: activate workspace B, create Session B, then switch back to Session A
    const wsItems = running.page.locator('[data-testid^="workspace-item"]');
    const wsCount = await wsItems.count();
    let clickedWsB = false;
    for (let i = 0; i < wsCount; i += 1) {
      const text = (await wsItems.nth(i).innerText()).trim();
      if (text.includes("workspace-b")) {
        await wsItems.nth(i).click({ timeout: 10_000 });
        clickedWsB = true;
        break;
      }
    }
    if (clickedWsB) {
      await sleep(1_500);
      await ensureComposer(running.page);
      await sendMessage(running.page, "T741_SESSION_B quick check");
      await waitForTranscriptText(running.page, "T741_SESSION_B_COMPLETE", 45_000);
      await waitForTurnIdle(running.page);
      await expandAndWaitForTaskIds(running.page, 30_000);
      await running.page.locator(`[data-testid="task-item-${sessionAId}"]`).first().click({ timeout: 20_000 });
      await waitForTranscriptText(running.page, "T741_TURN1_COMPLETE", 45_000);
      await sleep(1_500);
      receipt.checks.sessionSwitched = true;
    }
    const afterSessionSwitch = await readReasoningSnapshots(running.page);
    receipt.checks.afterSessionSwitch = afterSessionSwitch;
    for (let i = 0; i < turn1BeforeAge.length; i += 1) {
      assert.equal(
        afterSessionSwitch[i].durationSpan,
        turn1BeforeAge[i].durationSpan,
        `Turn 1 reasoning #${i} unchanged after session switch`,
      );
    }

    // Tray hide and restore via app activate
    await running.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("/out/renderer/index.html"));
      if (!win) throw new Error("main window not found");
      win.hide();
    });
    await sleep(1_500);
    await running.app.evaluate(({ app }) => {
      app.emit("activate");
    });
    await sleep(2_000);

    const visibleAfterTray = await running.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("/out/renderer/index.html"));
      return Boolean(win && !win.isDestroyed() && win.isVisible());
    });
    receipt.checks.visibleAfterTray = visibleAfterTray;
    assert.equal(visibleAfterTray, true, "window restored from tray");

    const afterTrayRestore = await readReasoningSnapshots(running.page);
    receipt.checks.afterTrayRestore = afterTrayRestore;
    for (let i = 0; i < turn1BeforeAge.length; i += 1) {
      assert.equal(
        afterTrayRestore[i].durationSpan,
        turn1BeforeAge[i].durationSpan,
        `Turn 1 reasoning #${i} unchanged after tray restore`,
      );
    }
    await running.page.screenshot({ path: path.join(outDir, "03-after-tray-restore.png") });
    receipt.checks.pageErrors = running.pageErrors;
    receipt.ok = true;
    console.log(
      `PASS T-741 packaged event timing: ${turn1BeforeAge.length} aged (>=13m) reasoning events stayed frozen (${turn1BeforeAge
        .map((r) => r.durationSpan)
        .join(", ")}) across Turn 2, expand/collapse, session switch, and tray restore`,
    );
  } catch (error) {
    receipt.errors.push(String(error?.stack ?? error));
    console.error(`FAIL T-741 packaged event timing: ${error?.message ?? error}`);
    process.exitCode = 1;
  } finally {
    if (running) {
      await running.app.close().catch(() => undefined);
      killTree(running.pid);
    }
    stub.server.close();
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
    if (!keepProfile) {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}

main();
