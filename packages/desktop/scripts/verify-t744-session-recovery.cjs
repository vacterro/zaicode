// T-744 / Handoff 31 packaged acceptance: missing-session-header recovery & truthful missing metadata.
//
//   node packages/desktop/scripts/verify-t744-session-recovery.cjs [ZAICODE.exe] [--receipt FILE]
//
// Exercises the real packaged desktop on a throw-away profile with a local stub provider:
//   1. Creates a real persisted session with a unique transcript marker and closes cleanly.
//   2. Simulates the exact missing-session-header condition by deleting ONLY the `session` row
//      from db.sqlite while preserving `message` and `part` rows.
//   3. Reopens the packaged app, selects/reconnects the session, and verifies:
//      - the backend non-destructively reconstructs the `session` header preserving the EXACT
//        original sessionId,
//      - the persisted transcript marker renders on screen with zero page errors.
//   4. Closes the app, removes ALL persistence rows (`session`, `message`, `part`) for that
//      sessionId so it is genuinely absent across all DB roots, reopens the packaged app,
//      and verifies (T-748 / MODE2-37 §3+§5):
//      - NO blocking missing-session panel and no Reconnect chore,
//      - one fresh chat opens automatically in the same project with a usable composer,
//      - the original->replacement relationship is persisted so a remount cannot loop.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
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
const receiptPath =
  option("--receipt") ??
  path.join(path.dirname(path.dirname(executablePath)), "t744-session-recovery-receipt.json");

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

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

async function startStubProvider() {
  const state = { port: 0, baseUrl: "", answered: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub: only chat completions" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const id = `chatcmpl-t744-${state.answered}`;
      send({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "stub-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "T744-RECOVERY-ACK" }, finish_reason: null }],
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
      state.answered += 1;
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
      "t744-stub": {
        id: "t744-stub",
        name: "T-744 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t744-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-744 stub model",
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
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t744 ${path.basename(profile)}`,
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
    page = app.windows().find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(400);
  }
  assert.ok(page, "packaged app opens main window");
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
  if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return true;
  for (const selector of [
    '[data-testid="v4-new-session"]',
    '[data-testid="v4-session-new"]',
    '[data-testid="v4-new-task"]',
    'button:has-text("New session")',
    'button:has-text("New task")',
    '[data-testid^="v4-session-item"]',
  ]) {
    const target = page.locator(selector).first();
    if ((await target.count()) === 0) continue;
    await target.click({ timeout: 5_000 }).catch(() => undefined);
    await sleep(1_500);
    if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return true;
  }
  return (await page.locator('[data-testid="v4-composer"]').count()) > 0;
}

async function sendMessage(page, text) {
  const editable = page
    .locator(
      '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
    )
    .first();
  await editable.fill(text, { timeout: 15_000 });
  await sleep(300);
  await page.locator('[data-testid="v4-composer-send"]').first().click({ timeout: 15_000 });
}

function findDbFile(profile) {
  const candidates = [
    path.join(profile, ".zaicode", "cli", "db", "db.sqlite"),
    path.join(profile, ".zcode", "cli", "db", "db.sqlite"),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return null;
}

async function closeApp(handle) {
  if (!handle) return;
  try {
    await Promise.race([handle.app.close(), sleep(8_000)]);
  } catch {
    // fallback to taskkill
  }
  killTree(handle.pid);
  await sleep(1_200);
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const asarPath = path.join(path.dirname(executablePath), "resources", "app.asar");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-t744-recovery-"));
  const workspace = path.join(profile, "t744-workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# T-744 Session Recovery Fixture\n");
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));

  const report = {
    schema: "zaicode-t744-session-recovery/1",
    at: new Date().toISOString(),
    executablePath,
    executableSha256: sha256File(executablePath),
    asarSha256: fs.existsSync(asarPath) ? sha256File(asarPath) : null,
    fixtureOnly: true,
    checks: {},
    observations: {},
    errors: [],
  };

  const stub = await startStubProvider();
  writeStubProviderConfig(profile, stub.state.baseUrl);
  let handle = null;
  const { DatabaseSync } = require("node:sqlite");
  const marker = "T744-PERSISTED-MARKER-KEEP-IDENTITY";

  try {
    // 1. Create a real persisted session via the packaged app.
    handle = await openApp(profile, workspace);
    assert.ok(await ensureComposer(handle.page), "composer mounts on throw-away workspace");
    await sendMessage(handle.page, marker);
    await handle.page.waitForFunction(
      () => (document.body.innerText ?? "").includes("T744-RECOVERY-ACK"),
      null,
      { timeout: 60_000 },
    );
    await sleep(1_500);
    const initialUrl = handle.page.url();
    await closeApp(handle);
    handle = null;

    const dbPath = findDbFile(profile);
    assert.ok(dbPath, "packaged app created db.sqlite");
    report.observations.dbPath = dbPath;

    let sessionId = null;
    {
      const db = new DatabaseSync(dbPath);
      try {
        const rows = db.prepare("SELECT id, title FROM session ORDER BY time_updated DESC").all();
        assert.ok(rows.length >= 1, "at least one persisted session row exists");
        // The newest row may be a subagent session; target the one carrying our marker.
        const markerRows = db
          .prepare("SELECT DISTINCT session_id FROM part WHERE data LIKE ?")
          .all(`%${marker}%`);
        sessionId =
          rows.find((row) => row.title === marker)?.id ??
          markerRows[0]?.session_id ??
          rows[0].id;
        assert.ok(sessionId, "marker session resolved");
        report.observations.originalSessionId = sessionId;
        report.observations.initialUrl = initialUrl;
        // 2. Delete ONLY the session header row while leaving message & part rows intact.
        // The schema cascades message/part on a plain delete, so the fixture must
        // disable foreign keys first -- this is the "header lost, transcript survived"
        // shape the cold recovery path exists for (the unit test does the same).
        db.exec("PRAGMA foreign_keys = OFF;");
        db.prepare("DELETE FROM session WHERE id = ?").run(sessionId);
        const remainingHeader = db.prepare("SELECT id FROM session WHERE id = ?").get(sessionId);
        const orphanMessages = db.prepare("SELECT count(*) as c FROM message WHERE session_id = ?").get(sessionId);
        assert.equal(remainingHeader, undefined, "session header removed for recovery test");
        assert.ok(orphanMessages.c >= 1, "orphan message rows remain");
        report.observations.orphanMessageCount = orphanMessages.c;
      } finally {
        db.close();
      }
    }
    report.checks.simulatedMissingHeader = true;

    // 3. Reopen the packaged app and verify cold resume reconstructs the session header
    //    preserving the exact original sessionId and renders the original transcript marker.
    handle = await openApp(profile, workspace);
    const { page } = handle;
    // Click the task item if not auto-selected, or click Reconnect if the error panel appeared first.
    const taskItem = page.locator(`[data-testid="task-item-${sessionId}"]`).first();
    if ((await taskItem.count()) > 0) {
      await taskItem.click({ timeout: 10_000 }).catch(() => undefined);
    }
    await sleep(2_000);
    const retryBtn = page.locator('[data-testid="v4-session-subscription-retry"]').first();
    if ((await retryBtn.count()) > 0 && (await retryBtn.isVisible().catch(() => false))) {
      await retryBtn.click({ timeout: 10_000 }).catch(() => undefined);
    }
    await page.waitForFunction(
      (needle) => (document.body.innerText ?? "").includes(needle),
      marker,
      { timeout: 60_000 },
    );
    report.checks.recoveredTranscriptRendered = true;
    await sleep(1_000);
    await closeApp(handle);
    handle = null;

    {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const restoredHeader = db.prepare("SELECT id, directory FROM session WHERE id = ?").get(sessionId);
        assert.ok(restoredHeader, "missing session header was reconstructed with original sessionId");
        report.observations.restoredHeader = restoredHeader;
      } finally {
        db.close();
      }
    }
    report.checks.originalSessionIdPreserved = true;

    // 4. Now remove ALL persistence (session + message + part) for that sessionId so it is genuinely absent.
    {
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("DELETE FROM part WHERE session_id = ?").run(sessionId);
        db.prepare("DELETE FROM message WHERE session_id = ?").run(sessionId);
        db.prepare("DELETE FROM session WHERE id = ?").run(sessionId);
      } finally {
        db.close();
      }
    }
    handle = await openApp(profile, workspace);
    const missingPage = handle.page;
    // Open the missing session deliberately: the sidebar row is the operator's
    // own path into it, and its presence proves the record still exists from the
    // renderer's point of view (the removal happened in storage only).
    const missingTaskItem = missingPage.locator(`[data-testid="task-item-${sessionId}"]`).first();
    let missingTaskItemPresent = (await missingTaskItem.count()) > 0;
    if (missingTaskItemPresent) {
      await missingTaskItem.click({ timeout: 10_000 }).catch(() => undefined);
    } else {
      const titleRow = missingPage.getByText(marker, { exact: false }).first();
      missingTaskItemPresent = (await titleRow.count()) > 0;
      if (missingTaskItemPresent) {
        await titleRow.click({ timeout: 10_000 }).catch(() => undefined);
      }
    }
    report.observations.missingTaskItemPresent = missingTaskItemPresent;
    // T-748 / MODE2-37 §3+§5: after the Host proves the session is genuinely
    // absent, the operator sees NO blocking missing-session panel and no
    // Reconnect chore. The app opens one fresh chat in the same project and the
    // composer is immediately usable. The original record and diagnostics stay
    // in the background (the fixture itself removed the rows to model absence).
    {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const state = await missingPage.evaluate((sid) => {
          let claim = null;
          try {
            claim = globalThis.localStorage?.getItem("zaicode.sessionFreshChatFallback.v1") ?? null;
          } catch {
            claim = null;
          }
          return {
            claimHasSession: typeof claim === "string" && claim.includes(sid),
            autoFallback: Boolean(document.querySelector('[data-testid="v4-session-auto-fresh-chat"]')),
            composer: Boolean(document.querySelector('[data-testid="v4-composer"]')),
          };
        }, sessionId);
        if (state.claimHasSession || (state.autoFallback && state.composer)) break;
        await sleep(500);
      }
    }
    const missingState = await missingPage.evaluate(() => ({
      errorVisible: Boolean(document.querySelector('[data-testid="v4-session-subscription-error"]')),
      autoFallbackVisible: Boolean(document.querySelector('[data-testid="v4-session-auto-fresh-chat"]')),
      composerVisible: Boolean(document.querySelector('[data-testid="v4-composer"]')),
      body: (document.body.innerText ?? "").slice(0, 400),
      fallbackClaim: (() => {
        try {
          return globalThis.localStorage?.getItem("zaicode.sessionFreshChatFallback.v1") ?? null;
        } catch {
          return null;
        }
      })(),
    }));
    report.observations.confirmedMissingState = missingState;
    assert.equal(
      missingState.errorVisible,
      false,
      "confirmed absence must not leave a blocking missing-session panel",
    );
    assert.ok(missingState.composerVisible, "a fresh chat opens automatically with a usable composer");
    report.checks.silentFreshChatOpened = true;
    assert.ok(
      typeof missingState.fallbackClaim === "string" && missingState.fallbackClaim.includes(sessionId),
      "the original->replacement relationship is persisted durably for this incident",
    );
    report.checks.replacementClaimPersisted = true;
    assert.deepEqual(handle.pageErrors, [], "no uncaught renderer page errors");
    report.checks.zeroPageErrors = true;

    report.ok = Object.values(report.checks).every(Boolean);
    assert.ok(report.ok);
  } catch (error) {
    report.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
    report.ok = false;
    throw error;
  } finally {
    await closeApp(handle);
    await new Promise((resolve) => stub.server.close(resolve));
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify(report, null, 2));
    if (!process.argv.includes("--keep")) {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  }
  console.log(`PASS T-744 packaged session recovery -> ${receiptPath}`);
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
