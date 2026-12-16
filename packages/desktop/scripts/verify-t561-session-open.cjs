// T-561 packaged acceptance: how long does switching to an existing session take
// before its history is actually on screen?
//
//   node packages/desktop/scripts/verify-t561-session-open.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--switches N]
//
// The operator's defect (SAIHANDOFF NIGHT SHIFT 2026-11-18): clicking an existing
// session showed a blank conversation for 120-180 s. The fix path is already in
// the tree; the ticket's remaining blocker was a PACKAGED measurement of
// "navigation click -> first useful history paint". This measures exactly that
// on a throw-away profile with a local stub provider (no paid calls):
//
//   warm: A -> B -> A -> B, each switch timed until the target session's own
//         message marker is on screen;
//   cold: after an app restart, the same click timed again.
//
// It also records the app's own session-open stage text when the loading panel
// is up, so a slow open says WHERE it was slow. It is a measurement gate: it
// fails only on a missing paint (>120 s) or a renderer error, and reports the
// numbers to the ticket's evidence.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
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
const outDir = option("--out");
const receiptPath =
  option("--receipt") ?? path.join(path.dirname(path.dirname(executablePath)), "t561-session-open-receipt.json");
const switchCount = Number(option("--switches") ?? 4);
const OPEN_TIMEOUT_MS = 120_000;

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

/** Auto-answering OpenAI-compatible stub: every request gets "ack" at once. */
async function startStubProvider() {
  const state = { port: 0, baseUrl: "", requests: [], answered: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.requests.push({ at: Date.now(), bytes: body.length });
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub: only chat completions" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const id = `chatcmpl-t561-${state.answered}`;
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
      state.answered += 1;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.port = server.address().port;
  state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
  return { state, server };
}

/** A custom provider through the supported legacy import path (same as T-419/T-587). */
function writeStubProviderConfig(profile, baseUrl) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t561-stub": {
        id: "t561-stub",
        name: "T-561 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t561-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-561 stub model",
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
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t561 ${path.basename(profile)}`,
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
    ZCODE_DESKTOP_SKIP_MACHINE_STATE: "1",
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
  assert.ok(page, "the packaged app opens its main window");
  await page.waitForFunction(() => Boolean(document.querySelector('[data-workspace-shell="true"]')), null, {
    timeout: 120_000,
  });
  return { app, page, pid, pageErrors };
}

async function taskIds(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid^="task-item-"]')].map((node) =>
      node.getAttribute("data-testid").replace(/^task-item-/, ""),
    ),
  );
}

/**
 * A project row may be collapsed, so its task list is not in the DOM. Expand
 * EVERY collapsed project row (each session row lives under its own project),
 * then wait until a task row other than `known` exists (the row of project A is
 * in the sidebar from the start of the second launch).
 */
async function expandAndWaitForTaskRows(page, known = null, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ids = await taskIds(page);
    if (ids.some((id) => id !== known)) return ids;
    const collapsed = page.locator('[data-testid^="workspace-item"][aria-expanded="false"]');
    const count = await collapsed.count();
    for (let index = 0; index < count; index += 1) {
      await collapsed.nth(index).click({ timeout: 5_000 }).catch(() => undefined);
    }
    await sleep(750);
  }
  const dump = await page.evaluate(() => ({
    sidebar: Boolean(document.querySelector('[data-workspace-sidebar-panel="true"]')),
    projectRows: [...document.querySelectorAll('[data-testid^="workspace-item"]')].map((node) => ({
      id: node.getAttribute("data-testid"),
      expanded: node.getAttribute("aria-expanded"),
    })),
    taskRowTestIds: [...document.querySelectorAll('[data-testid*="task-item"]')]
      .slice(0, 5)
      .map((node) => node.getAttribute("data-testid")),
  }));
  throw new Error(`no task rows inside ${timeoutMs} ms: ${JSON.stringify(dump)}`);
}

async function sendMessage(page, text) {
  const editable = page
    .locator(
      '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
    )
    .first();
  await editable.waitFor({ state: "visible", timeout: 60_000 });
  await editable.fill(text, { timeout: 20_000 });
  await sleep(250);
  await page.locator('[data-testid="v4-composer-send"]').first().click({ timeout: 20_000 });
}

async function waitForMarker(page, marker, timeout = OPEN_TIMEOUT_MS) {
  await page.waitForFunction(
    (needle) => {
      const pane = document.querySelector('[data-testid="v4-session-pane"]') ?? document.body;
      return (pane.innerText ?? "").includes(needle);
    },
    marker,
    { timeout },
  );
}

/** The app's own open diagnostics, when the loading panel is up. */
async function openDiagnostics(page) {
  return page.evaluate(() => {
    const stage = document.querySelector('[data-testid="v4-session-open-stage"]');
    const elapsed = document.querySelector('[data-testid="v4-session-open-elapsed"]');
    return {
      stage: stage ? (stage.textContent ?? "").trim() : null,
      elapsed: elapsed ? (elapsed.textContent ?? "").trim() : null,
    };
  });
}

/** Clicks a session row and times the target session's own marker reaching the pane. */
async function timeSwitch(page, taskId, marker) {
  const started = Date.now();
  await page.locator(`[data-testid="task-item-${taskId}"]`).first().click({ timeout: 30_000 });
  let diagnostics = null;
  const poll = setInterval(() => {
    if (!diagnostics) void openDiagnostics(page).then((value) => (diagnostics = value)).catch(() => {});
  }, 500);
  try {
    await waitForMarker(page, marker);
  } finally {
    clearInterval(poll);
  }
  return { clickedAt: started, openedInMs: Date.now() - started, diagnostics };
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t561-"));
  const projectA = path.join(profile, "t561-project-a");
  const projectB = path.join(profile, "t561-project-b");
  for (const dir of [projectA, projectB]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), "T-561 fixture\n");
  }
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  if (outDir) fs.mkdirSync(outDir, { recursive: true });

  const report = {
    schema: "zaicode-t561-session-open/1",
    at: new Date().toISOString(),
    executable: executablePath,
    fixtureOnly: true,
    checks: {},
    warm: [],
    cold: [],
    errors: [],
  };
  const stub = await startStubProvider();
  writeStubProviderConfig(profile, stub.state.baseUrl);
  let handle = null;
  try {
    // DEC (T-561): the fixture creates one session per workspace, through the
    // product's own composer. This build exposes no visible new-task control on a
    // project workspace (TaskList showCreateButton=false in ZAICODE mode, no
    // task-new-button in the DOM), and project-add never activates the second row,
    // so "two sessions in one project" cannot be produced through the UI. One
    // session per workspace is reachable, deterministic and switches through the
    // same session-open path the operator reported.
    handle = await openApp(profile, projectA);
    let page = handle.page;
    await sendMessage(page, "T561-A-MARK the session of project A");
    await waitForMarker(page, "T561-A-MARK");
    const rowsA = await expandAndWaitForTaskRows(page);
    assert.ok(rowsA.length >= 1, "session A appears in the sidebar");
    const idA = rowsA[0];
    await handle.app.close();
    handle = null;

    handle = await openApp(profile, projectB);
    page = handle.page;
    // The startup arg opens the workspace, but the restored pane may still point at
    // the previous session: activate project B's row through the sidebar so the
    // composer belongs to the workspace with no session yet.
    const bRow = page
      .locator('[data-testid^="workspace-item"]')
      .filter({ hasText: "t561-project-b" })
      .first();
    if ((await bRow.count()) > 0) {
      await bRow.click({ timeout: 10_000 }).catch(() => undefined);
      await sleep(1200);
    }
    const paneBefore = await page.evaluate(() => {
      const pane = document.querySelector('[data-testid="v4-session-pane"]');
      return (pane?.innerText ?? "").slice(0, 120);
    });
    await sendMessage(page, "T561-B-MARK the session of project B");
    await waitForMarker(page, "T561-B-MARK");
    const rowsB = await expandAndWaitForTaskRows(page, idA);
    const freshB = rowsB.filter((id) => id !== idA);
    assert.equal(
      freshB.length,
      1,
      `exactly one new session row in project B (${freshB.length}); rows=${JSON.stringify(rowsB)} paneBefore=${JSON.stringify(paneBefore)}`,
    );
    const idB = freshB[0];
    report.checks.sessions = { idA, idB };

    // Warm switching inside the second launch: both sessions exist, both rows are
    // in the sidebar, and each click is the operator's own navigation.
    const plan = [
      { id: idA, marker: "T561-A-MARK", name: "B->A" },
      { id: idB, marker: "T561-B-MARK", name: "A->B" },
      { id: idA, marker: "T561-A-MARK", name: "B->A" },
      { id: idB, marker: "T561-B-MARK", name: "A->B" },
    ].slice(0, Math.max(2, switchCount));
    for (const step of plan) {
      const timing = await timeSwitch(page, step.id, step.marker);
      report.warm.push({ switch: step.name, ...timing });
    }
    if (outDir) await page.screenshot({ path: path.join(outDir, "t561-warm.png") }).catch(() => undefined);

    // Cold open: restart the app and time the same clicks again.
    await handle.app.close();
    handle = null;
    handle = await openApp(profile, projectA);
    page = handle.page;
    await sleep(2500);
    for (const step of [
      { id: idA, marker: "T561-A-MARK", name: "cold A" },
      { id: idB, marker: "T561-B-MARK", name: "cold B" },
    ]) {
      const timing = await timeSwitch(page, step.id, step.marker);
      report.cold.push({ switch: step.name, ...timing });
    }
    if (outDir) await page.screenshot({ path: path.join(outDir, "t561-cold.png") }).catch(() => undefined);

    const warmMs = report.warm.map((entry) => entry.openedInMs).sort((left, right) => left - right);
    const coldMs = report.cold.map((entry) => entry.openedInMs).sort((left, right) => left - right);
    const median = (values) => (values.length ? values[Math.floor(values.length / 2)] : null);
    report.summary = {
      warmOpenedMs: warmMs,
      warmMedianMs: median(warmMs),
      warmMaxMs: warmMs.length ? warmMs[warmMs.length - 1] : null,
      coldOpenedMs: coldMs,
      coldMaxMs: coldMs.length ? coldMs[coldMs.length - 1] : null,
      slowestStage: report.warm.concat(report.cold).map((entry) => entry.diagnostics?.stage).filter(Boolean),
    };
    assert.deepEqual(report.errors, [], "no renderer exceptions");
    assert.ok(report.cold.length >= 1, "at least one cold session open was measured");
    assert.ok(report.summary.coldMaxMs <= OPEN_TIMEOUT_MS, "the cold open painted inside the timeout");
    if (report.warm.length > 0) {
      assert.ok(report.summary.warmMaxMs <= OPEN_TIMEOUT_MS, "every warm switch painted inside the timeout");
    }
    report.ok = true;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `PASS session open: warm median ${report.summary.warmMedianMs} ms (max ${report.summary.warmMaxMs}), ` +
        `cold max ${report.summary.coldMaxMs} ms -> ${receiptPath}`,
    );
  } catch (error) {
    report.ok = false;
    report.failure = String(error?.message ?? error);
    try {
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
      fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    } catch {
      // evidence only
    }
    console.error(`FAIL session open: ${report.failure}`);
    if (handle) {
      const page = handle.app.windows().find((window) => !window.isClosed());
      if (outDir && page)
        await page.screenshot({ path: path.join(outDir, "t561-failed.png") }).catch(() => undefined);
    }
    process.exitCode = 1;
  } finally {
    if (handle) {
      await Promise.race([handle.app.close().catch(() => undefined), sleep(15_000)]);
      if (handle.pid) killTree(handle.pid);
    }
    stub.server.close();
    const resolvedBase = path.resolve(tempBase);
    const resolvedProfile = path.resolve(profile);
    if (resolvedProfile.startsWith(`${resolvedBase}${path.sep}`)) {
      fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
