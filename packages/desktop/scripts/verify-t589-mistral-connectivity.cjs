#!/usr/bin/env node
// T-589 packaged acceptance: the model connectivity probe sent to a local
// OpenAI-compatible Mistral stand-in must carry only parameters Mistral
// documents. The stand-in answers a normal SSE chat completion, so a green run
// proves the real request pipeline, IPC, provider resolver and UI feedback all
// work together, without a live Mistral key.
//
//   node packages/desktop/scripts/verify-t589-mistral-connectivity.cjs [ZAICODE.exe] --out DIR
//
// The mock records the parsed JSON body it received. The receipt stores the
// sanitized body only (never headers, never credentials).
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

const PROVIDER_ID = "custom-mistral";
const PROVIDER_NAME = "Mistral Test";
const MODEL_ID = "mistral-small-latest";
const UNDOCUMENTED = ["thinking", "enable_thinking", "reasoning", "reasoning_effort", "max_completion_tokens"];

const requests = [];
let mockPort = 0;

function sseChunk(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

// The app's provider transport honours network.httpProxy. Speaking proxy
// protocol keeps the request URL's host exactly `api.mistral.ai`, so the
// host-scoped Mistral policy is the code under test (a 127.0.0.1 mock would
// silently exercise the generic path instead).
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
  const record = {
    method: request.method,
    path: target ? target.pathname : (request.url ?? "").split("?")[0],
    host: target?.host ?? request.headers.host ?? null,
    absoluteForm: Boolean(target && /^https?:$/.test(target.protocol)),
    hasAuthorization: Boolean(request.headers.authorization),
    body,
  };
  requests.push(record);
  if (!record.path.endsWith("/chat/completions")) {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "mock serves chat completions only" } }));
    return;
  }
  const model = body?.model ?? MODEL_ID;
  const created = Math.floor(Date.now() / 1000);
  // Title generation and other auxiliary calls request a plain JSON completion
  // (no stream flag); only a real streaming request gets SSE.
  if (body?.stream !== true) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: "chatcmpl-t589",
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
    );
    return;
  }
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    sseChunk({
      id: "chatcmpl-t589",
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
    }),
  );
  response.write(
    sseChunk({
      id: "chatcmpl-t589",
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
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
  const profile = fs.mkdtempSync(path.join(base, "zaicode-t589-"));
  // Never let the gate start the operator's paid windows.
  writeJson(path.join(profile, "zaicode-engines.json"), { keepWindowsRolling: false });
  // The exact shape the user's own config produces: custom OpenAI-compatible
  // endpoint, chat completions, Mistral model. The URL keeps Mistral's host;
  // network.httpProxy below routes it to this mock.
  const providerBaseUrl = "http://api.mistral.ai/openai/v1";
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
              access: { type: "api-key", apiKey: "t589-test-key" },
              api: {
                type: "openai-chat-completions",
                baseUrl: providerBaseUrl,
              },
              personalModelIds: [MODEL_ID],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_ID },
    },
  });
  // CLI network config (the runtime's own user config): the provider transport
  // sends every request through this proxy, exactly as a corporate proxy user
  // would. The request URL stays http://api.mistral.ai/....
  writeJson(path.join(profile, ".zcode", "cli", "config.json"), {
    network: { httpProxy: `http://127.0.0.1:${mockPort}` },
  });
  // The user runs the Estonian UI; the proof must exercise that locale too.
  writeJson(path.join(profile, ".zcode", "v2", "setting.json"), {
    locale: "et-EE",
    localePreference: "et-EE",
  });

  // A throw-away workspace gives the chat phase a real session ledger.
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# T-589 acceptance workspace\n");

  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t589 ${path.basename(profile)}`,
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
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  // An inherited proxy would take precedence over the seeded CLI config and
  // send the probe to the operator's real proxy.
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

  const consoleErrors = [];
  const pageErrors = [];
  const logLines = [];
  let app = null;
  const result = {
    ticket: "T-589",
    executable: executablePath,
    mockPort,
    provider: { baseUrl: "http://api.mistral.ai/openai/v1", model: MODEL_ID, apiType: "openai-chat-completions" },
    checks: {},
    requests: [],
    ui: {},
    consoleErrors,
    pageErrors,
    logLines,
  };
  const checks = result.checks;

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
      page.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 600)));
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text().slice(0, 600));
        if (message.text().includes("dropped parameters")) logLines.push(message.text().slice(0, 400));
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

    const settingsButton = page.getByTestId("task-settings-button").filter({ visible: true }).first();
    await settingsButton.waitFor({ state: "visible", timeout: 60_000 });
    await settingsButton.click();
    const providerNav = page.getByTestId("settings-section-nav-modelProvider");
    await providerNav.waitFor({ state: "visible", timeout: 60_000 });
    await providerNav.click();
    checks.settingsOpen = true;

    const providerItem = page
      .locator('[data-testid^="model-provider-nav-item-"]')
      .filter({ hasText: PROVIDER_NAME })
      .first();
    await providerItem.waitFor({ state: "visible", timeout: 60_000 });
    await providerItem.click();
    await page.getByTestId("model-provider-base-url-input").first().waitFor({ state: "visible", timeout: 30_000 });
    const seededBaseUrl = await page.getByTestId("model-provider-base-url-input").first().inputValue();
    assert.equal(
      seededBaseUrl.replace(/\/+$/, ""),
      "http://api.mistral.ai/openai/v1",
      "the UI shows the seeded provider endpoint",
    );
    checks.seededProviderVisible = true;

    const testButton = page
      .locator('button[title="Testi mudelit"], button[title="Test model"]')
      .first();
    await testButton.waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(await testButton.isDisabled(), false, "the test button is enabled");
    await testButton.click();

    const feedback = page.getByTestId("provider-detail-feedback-viewport");
    const feedbackText = await feedback
      .locator("text=/ühendatud|connected|ebaõnnestus|failed/i")
      .first()
      .innerText({ timeout: 90_000 })
      .catch(async () => (await feedback.innerText().catch(() => "")) || "");
    result.ui.feedback = feedbackText.slice(0, 400);
    checks.feedbackShown = Boolean(feedbackText);
    if (/ebaõnnestus|failed/i.test(feedbackText)) {
      throw new Error(`connectivity test failed in UI: ${feedbackText.slice(0, 300)}`);
    }
    assert.match(feedbackText, /ühendatud|connected/i, "the UI reports a successful connection");
    checks.uiSuccess = true;

    const deadlineRequests = Date.now() + 15_000;
    while (requests.length === 0 && Date.now() < deadlineRequests) await sleep(250);
    assert.ok(requests.length > 0, "the mock received the probe request");
    checks.requestSeen = true;

    const chatRequest = requests.find((entry) => entry.path.endsWith("/chat/completions"));
    assert.ok(chatRequest, "the probe used the OpenAI chat completions path");
    checks.path = chatRequest.path;
    assert.equal(chatRequest.host, "api.mistral.ai", "the request URL host is the real Mistral host");
    assert.equal(chatRequest.absoluteForm, true, "the request went through the configured HTTP proxy");
    checks.host = chatRequest.host;
    checks.proxied = chatRequest.absoluteForm;
    assert.equal(chatRequest.body?.model, MODEL_ID, "the probe carries the selected model");
    checks.model = chatRequest.body?.model;
    assert.equal(chatRequest.hasAuthorization, true, "the provider credential reached the endpoint");
    checks.credentialPresent = true;

    const keys = Object.keys(chatRequest.body ?? {}).sort();
    result.ui.requestKeys = keys;
    for (const forbidden of UNDOCUMENTED) {
      assert.equal(forbidden in (chatRequest.body ?? {}), false, `probe body must not carry ${forbidden}`);
    }
    checks.undocumentedAbsent = true;
    assert.ok("max_tokens" in (chatRequest.body ?? {}), "the documented max_tokens budget is present");
    checks.maxTokensPresent = true;
    assert.ok(!("null" in (chatRequest.body ?? {})), "no placeholder null key");
    for (const [key, value] of Object.entries(chatRequest.body ?? {})) {
      assert.notEqual(value, undefined, `key ${key} must not be undefined`);
    }
    checks.noPlaceholderKeys = true;

    // Chat phase: the same bound model through the real conversation runtime.
    // The probe proves the request shape; a chat turn additionally proves the
    // agent runtime accepts and completes a reply from a Mistral-shaped model.
    result.chat = { attempted: true, available: false };
    try {
      await page.getByTestId("settings-back-button").first().click({ timeout: 10_000 });
    } catch {
      // A settings page that closes on navigation is fine too.
    }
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
    if ((await composer.count().catch(() => 0)) > 0) {
      const input = page
        .locator(
          '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
        )
        .first();
      await input.fill("ping", { timeout: 20_000 });
      const send = page.locator('[data-testid="v4-composer-send"]').first();
      if ((await send.count().catch(() => 0)) > 0) {
        await send.click({ timeout: 20_000 });
      } else {
        await page.keyboard.press("Enter");
      }
      const chatDeadline = Date.now() + 180_000;
      let turnRequest = null;
      while (Date.now() < chatDeadline) {
        turnRequest = requests.find(
          (entry) =>
            entry !== chatRequest &&
            entry.path.endsWith("/chat/completions") &&
            Array.isArray(entry.body?.messages) &&
            entry.body.messages.some(
              (message) => message.role === "user" && String(message.content ?? "").includes("ping"),
            ),
        );
        if (turnRequest) break;
        await sleep(500);
      }
      assert.ok(turnRequest, "the chat turn reached the mock model");
      const turnKeys = Object.keys(turnRequest.body ?? {}).sort();
      result.chat.requestKeys = turnKeys;
      for (const forbidden of UNDOCUMENTED) {
        assert.equal(
          forbidden in (turnRequest.body ?? {}),
          false,
          `chat body must not carry ${forbidden}`,
        );
      }
      result.chat.undocumentedAbsent = true;
      const replyDeadline = Date.now() + 120_000;
      let replySeen = false;
      while (Date.now() < replyDeadline) {
        replySeen = await page
          .getByText("ok", { exact: true })
          .first()
          .isVisible()
          .catch(() => false);
        if (replySeen) break;
        await sleep(500);
      }
      result.chat.replySeen = replySeen;
      assert.ok(replySeen, "the assistant reply rendered in the conversation");
      result.chat.available = true;
      checks.chatTurnCompleted = true;
    } else {
      result.chat.reason = "composer did not become available in the packaged build";
    }

    // Every request this run produced (probe, chat turn, auto-goal
    // continuation, title generation) must obey the same provider policy.
    const violations = [];
    for (const entry of requests) {
      for (const forbidden of UNDOCUMENTED) {
        if (entry.body && forbidden in entry.body) {
          violations.push({ path: entry.path, parameter: forbidden });
        }
      }
    }
    assert.deepEqual(violations, [], `no request may carry undocumented parameters: ${JSON.stringify(violations)}`);
    checks.allRequestsClean = true;

    if (outDir) {
      const sanitized = requests.map((entry) => ({
        method: entry.method,
        path: entry.path,
        host: entry.host,
        hasAuthorization: entry.hasAuthorization,
        body: entry.body,
        keys: Object.keys(entry.body ?? {}).sort(),
      }));
      result.requests = sanitized;
      await page.screenshot({ path: path.join(outDir, "settings-connectivity.png") }).catch(() => undefined);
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
        fs.writeFileSync(
          path.join(outDir, "failure-receipt.json"),
          JSON.stringify({ executable: executablePath, mockPort, requests, consoleErrors, pageErrors, logLines }, null, 2),
        );
      } catch {
        // best effort only
      }
    }
    process.exitCode = 1;
  });
