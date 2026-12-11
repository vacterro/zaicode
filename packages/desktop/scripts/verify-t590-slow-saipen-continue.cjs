#!/usr/bin/env node
// T-590 packaged acceptance: a SAIPEN `cc` in a project whose launcher takes
// longer than the old 15s cap must complete instead of being killed and
// suspending the queue with guard.recognizedContinueSaipenTimeout.
//
//   node packages/desktop/scripts/verify-t590-slow-saipen-continue.cjs [ZAICODE.exe] --out DIR
//
// The fixture launcher is a .cmd under a throw-away saipen_home that sleeps
// ~20s, then answers canonical JSON and records a completion marker. The old
// build killed it at 15s (no marker); the fixed build waits its 300s budget.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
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
const outDir = option("--out");
if (outDir) fs.mkdirSync(outDir, { recursive: true });
// "fixed" (default) proves the 20s launcher completes under the new budget;
// "timeout" is the red control: the same fixture with the old 15s budget must
// still be killed and must still suspend the queue.
const mode = option("--expect") ?? "fixed";
assert.ok(mode === "fixed" || mode === "timeout", `unknown --expect mode: ${mode}`);
const launcherTimeoutOverride = option("--launcher-timeout-ms");

const PROVIDER_ID = "custom-t590";
const PROVIDER_NAME = "T590 Fixture";
const MODEL_ID = "fixture-model";
const UNDOCUMENTED = ["thinking", "enable_thinking", "reasoning", "reasoning_effort", "max_completion_tokens"];
const requests = [];
let mockPort = 0;

const server = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  let target = null;
  try {
    target = new URL(request.url ?? "");
  } catch {
    target = null;
  }
  requests.push({
    method: request.method,
    path: target ? target.pathname : request.url,
    body,
  });
  const model = body?.model ?? MODEL_ID;
  const created = Math.floor(Date.now() / 1000);
  if (body?.stream !== true) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: "chatcmpl-t590",
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
    );
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  // Keep the turn busy long enough for the next composer submission to queue.
  await sleep(6_000);
  response.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-t590",
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-t590",
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    })}\n\n`,
  );
  response.write("data: [DONE]\n\n");
  response.end();
});

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  mockPort = server.address().port;

  const base = require("node:os").tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const profile = fs.mkdtempSync(path.join(base, "zaicode-t590-"));
  const workspace = path.join(profile, "workspace");
  const fakeHome = path.join(profile, "fake-saipen-home");
  const marker = path.join(profile, "t590-launcher-marker.txt");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, "bin"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# T-590 acceptance workspace\n");
  writeJson(path.join(profile, "zaicode-engines.json"), { keepWindowsRolling: false });

  // A SAIPEN project: the cheap .saipen probe selects the project owner, and
  // STATE names a throw-away home with our slow launcher.
  writeJson(path.join(workspace, ".saipen", "MANIFEST.json"), { schema_version: 1 });
  fs.mkdirSync(path.join(workspace, ".saipen"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".saipen", "STATE.md"),
    [
      "phase: DONE",
      "task: none",
      'next_action: "saipen continue"',
      "agent: fixture",
      `saipen_home: "${fakeHome.replace(/\\/g, "/")}"`,
      "",
    ].join("\n"),
  );
  // ~20s: above the old 15s cap, far below the 300s fixed budget.
  fs.writeFileSync(
    path.join(fakeHome, "bin", "saipen.cmd"),
    [
      "@echo off",
      // The goal verifier polls status; answer that immediately so only the
      // recognized continue launcher is measured.
      'if /I "%~1"=="status" (',
      '  echo {"ok":true,"phase":"DONE","claimed_ticket":null,"top_workable_ticket":null,"blocker":"none"}',
      "  exit /b 0",
      ")",
      `echo start %TIME% timeout=%ZCODE_SAIPEN_LAUNCHER_TIMEOUT_MS% args=%* >> "${marker}"`,
      "ping -n 21 127.0.0.1 >nul",
      `echo done %TIME% >> "${marker}"`,
      'echo {"ok":true,"receipt":"accepted","action":"PHASE TEST T-590","ticket":"T-590","detail":"slow fixture answered"}',
      "",
    ].join("\r\n"),
  );

  writeJson(path.join(profile, ".zaicode", "v2", "provider_config.json"), {
    schemaVersion: 1,
    config: {
      providerOrder: [PROVIDER_ID],
      providerConfigRules: {
        providerRules: [
          {
            providerId: PROVIDER_ID,
            providerName: PROVIDER_NAME,
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "t590-test-key" },
              api: { type: "openai-chat-completions", baseUrl: "http://t590.invalid/openai/v1" },
              personalModelIds: [MODEL_ID],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_ID },
    },
  });
  writeJson(path.join(profile, ".zcode", "cli", "config.json"), {
    network: { httpProxy: `http://127.0.0.1:${mockPort}` },
  });
  writeJson(path.join(profile, ".zcode", "v2", "setting.json"), {
    locale: "et-EE",
    localePreference: "et-EE",
  });

  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t590 ${path.basename(profile)}`,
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
    ZCODE_DESKTOP_SKIP_MACHINE_STATE: "1",
  };
  if (launcherTimeoutOverride) env.ZCODE_SAIPEN_LAUNCHER_TIMEOUT_MS = launcherTimeoutOverride;
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ]) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) {
      delete env[key];
    }
  }

  const result = {
    ticket: "T-590",
    mode,
    executable: executablePath,
    checks: {},
    launcher: {},
    ui: {},
    requests,
    consoleErrors: [],
    pageErrors: [],
  };
  const checks = result.checks;
  let app = null;
  try {
    app = await _electron.launch({
      executablePath,
      args: [`--user-data-dir=${profile}`, `--open-workspace=${workspace}`, ...QUIET_LAUNCH_ARGS],
      cwd: profile,
      env,
      timeout: 120_000,
    });
    installQuietWindows(app);
    const watch = (page) => {
      page.on("pageerror", (error) => result.pageErrors.push(String(error?.stack ?? error).slice(0, 600)));
      page.on("console", (message) => {
        if (message.type() === "error") result.consoleErrors.push(message.text().slice(0, 600));
      });
    };
    app.on("window", watch);
    for (const window of app.windows()) watch(window);

    const deadline = Date.now() + 90_000;
    let page;
    while (!page && Date.now() < deadline) {
      page = app.windows().find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
      if (!page) await sleep(500);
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
    checks.window = true;

    const composer = page.locator('[data-testid="v4-composer"]').first();
    const composerDeadline = Date.now() + 120_000;
    while (Date.now() < composerDeadline) {
      if ((await composer.count().catch(() => 0)) > 0) break;
      for (const selector of [
        '[data-testid="v4-new-session"]',
        '[data-testid="v4-session-new"]',
        '[data-testid="v4-new-task"]',
        '[data-testid^="v4-session-item"]',
      ]) {
        const entry = page.locator(selector).first();
        if ((await entry.count().catch(() => 0)) === 0) continue;
        await entry.click({ timeout: 5_000 }).catch(() => undefined);
        await sleep(1_000);
        break;
      }
      await sleep(1_000);
    }
    assert.ok((await composer.count().catch(() => 0)) > 0, "the composer is available");
    checks.composer = true;

    // Auto Goal would own the continuation (goal domain) before the SAIPEN
    // project boundary; turn it off so `cc` reaches runSaipenContinueLauncher.
    const autoGoal = page.locator('[data-testid="zaicode-auto-goal"]').first();
    if ((await autoGoal.count().catch(() => 0)) > 0) {
      await autoGoal.click({ timeout: 10_000 });
      await sleep(1_000);
      checks.autoGoalOff = true;
    }

    const input = page
      .locator(
        '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
      )
      .first();
    const send = page.locator('[data-testid="v4-composer-send"]').first();
    const submit = async (text) => {
      await input.fill(text, { timeout: 20_000 });
      if ((await send.count().catch(() => 0)) > 0) {
        await send.click({ timeout: 20_000 });
      } else {
        await page.keyboard.press("Enter");
      }
    };
    // One slow turn keeps the session busy; `cc` then queues and the
    // auto-drain dispatches it through the recognized-continue boundary.
    await submit("hello");
    await sleep(1_500);
    const started = Date.now();
    await submit("cc");
    checks.ccSubmitted = true;

    const logDir = path.join(profile, ".zcode", "cli", "log");
    const readLogFlags = () => {
      let timeoutLogged = false;
      let suspendedLogged = false;
      if (fs.existsSync(logDir)) {
        for (const name of fs.readdirSync(logDir)) {
          const text = fs.readFileSync(path.join(logDir, name), "utf8");
          if (
            text.includes("recognizedContinueSaipenTimeout") ||
            text.includes("did not answer within")
          ) {
            timeoutLogged = true;
          }
          if (text.includes("queue was suspended")) suspendedLogged = true;
        }
      }
      return { timeoutLogged, suspendedLogged };
    };

    const markerDeadline = Date.now() + (mode === "timeout" ? 200_000 : 90_000);
    let markerText = "";
    let logFlags = { timeoutLogged: false, suspendedLogged: false };
    let pauseText = false;
    while (Date.now() < markerDeadline) {
      markerText = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
      logFlags = readLogFlags();
      pauseText = await page
        .getByText(/Järjekord peatati|Queue was paused/i)
        .first()
        .isVisible()
        .catch(() => false);
      const settled = mode === "fixed" ? /done/i.test(markerText) : logFlags.suspendedLogged;
      if (settled) break;
      await sleep(500);
    }
    result.launcher.marker = markerText.trim();
    result.launcher.elapsedMs = Date.now() - started;
    result.ui.pauseText = pauseText;
    result.ui.timeoutLogged = logFlags.timeoutLogged;
    result.ui.suspendedLogged = logFlags.suspendedLogged;
    assert.match(markerText, /start/i, "the SAIPEN launcher was invoked");

    if (mode === "timeout") {
      // Red control: the same 20s fixture with the old 15s budget is killed and
      // the queue surfaces the timeout, proving this harness detects the defect.
      assert.doesNotMatch(markerText, /done/i, "the old budget killed the launcher before it answered");
      assert.equal(logFlags.timeoutLogged, true, "the launcher timeout was recorded");
      assert.equal(logFlags.suspendedLogged, true, "the queue was suspended on the timeout");
      checks.oldBudgetKilledLauncher = true;
      checks.timeoutRecorded = true;
      checks.queueSuspended = true;
    } else {
      assert.match(markerText, /done/i, "the launcher finished instead of being killed at the old 15s cap");
      checks.launcherCompleted = true;
      assert.ok(
        result.launcher.elapsedMs >= 15_000,
        `the fixture really outlived the old cap: ${result.launcher.elapsedMs}ms`,
      );
      checks.outlivedOldCap = true;
      assert.equal(pauseText, false, "the queue did not suspend on a launcher timeout");
      checks.queueNotSuspended = true;
      assert.equal(logFlags.timeoutLogged, false, "no launcher timeout was recorded");
      assert.equal(logFlags.suspendedLogged, false, "the queue was not suspended");
      checks.noTimeoutRecorded = true;
    }

    if (outDir) {
      await page.screenshot({ path: path.join(outDir, "after-slow-continue.png") }).catch(() => undefined);
      writeJson(path.join(outDir, "receipt.json"), { ...result, profile });
    }
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } finally {
    if (app) await app.close().catch(() => undefined);
    await new Promise((resolve) => server.close(resolve));
  }
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    console.error(String(error?.stack ?? error));
    if (outDir) {
      try {
        fs.writeFileSync(path.join(outDir, "failure.txt"), String(error?.stack ?? error));
      } catch {
        // best effort
      }
    }
    process.exitCode = 1;
  });
