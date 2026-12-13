// T-509 packaged acceptance (SRC-357 section 17).
//
// One disposable profile, two independent project workspaces, one fake
// OpenAI-compatible upstream, the packaged ZAICODE build under test. Each
// launch opens its workspace with the product's own --open-workspace flag, so
// the turn lands in that workspace's task index instead of the general
// conversation.
//
//   A  stream partial text, kill the socket  -> streamOutputCommitted=true,
//      commitProvenance=PARTIAL_TEXT; the packaged renderer accepts the
//      snapshot and renders the partial output with no schema fault.
//   B  refuse before any output              -> streamOutputCommitted=false.
//   C  answer cleanly in the SECOND project  -> ordinary session.
//   R  relaunch and reopen each workspace    -> both stored tasks replay on
//      their initial snapshots, isolated, with no schema fault.
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const executablePath = path.resolve(
  process.argv[2] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"),
);
const outDir = path.resolve(__dirname, "../.t509-acceptance");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "t509-acc-"));
fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));

const TITLES = {
  A: "t509 A: stream then fail",
  B: "t509 B: fail before stream",
  C: "t509 C: second project clean",
};

const state = { mode: "clean", requests: [] };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    state.requests.push({ url: req.url, method: req.method, bodyBytes: body.length, mode: state.mode });
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "t509-streamer" }], object: "list" }));
      return;
    }
    const sse = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
    if (state.mode === "stream-then-abort") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(sse({ id: "t509", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "partial answer " } }] }));
      setTimeout(() => req.socket.destroy(), 200);
      return;
    }
    if (state.mode === "fail-before-stream") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "t509 upstream refused before streaming", type: "server_error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(sse({ id: "t509", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "clean answer" } }] }));
    res.write(sse({ id: "t509", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

const report = {
  schema: "t509-packaged-acceptance/2",
  ok: false,
  executablePath,
  profile,
  executableSha256: crypto.createHash("sha256").update(fs.readFileSync(executablePath)).digest("hex"),
  asarSha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(path.dirname(executablePath), "resources", "app.asar"))).digest("hex"),
  scenarios: {},
  pageErrors: [],
  consoleErrors: [],
};

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {}
}

function seedProviderConfig(port) {
  const cfg = {
    schemaVersion: 1,
    config: {
      providerOrder: ["t509fake"],
      providerConfigRules: {
        providerRules: [
          {
            providerId: "t509fake",
            providerName: "T509 Fake",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "t509-fake-key" },
              api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` },
              personalModelIds: ["t509-streamer"],
              modelOrder: ["t509-streamer"],
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: [{ providerId: "t509fake", modelId: "t509-streamer", config: {} }],
        manualProviderModelRules: [],
      },
    },
  };
  for (const root of [".zaicode", ".zcode"]) {
    fs.mkdirSync(path.join(profile, root, "v2"), { recursive: true });
    fs.writeFileSync(path.join(profile, root, "v2", "provider_config.json"), JSON.stringify(cfg, null, 2));
  }
}

function envFor() {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t509 ${path.basename(profile)}`,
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
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) delete env[key];
  }
  return env;
}

async function launch(workspace) {
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, `--open-workspace=${workspace}`, ...QUIET_LAUNCH_ARGS],
    cwd: profile,
    env: envFor(),
    timeout: 90_000,
  });
  const requiet = installQuietWindows(app);
  const pid = app.process().pid;
  let page;
  for (let i = 0; i < 120; i++) {
    page = app.windows().find((p) => p.url().includes("/out/renderer/index.html"));
    if (page) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!page) throw new Error("renderer window appeared");
  page.on("pageerror", (e) => report.pageErrors.push(String(e).slice(0, 600)));
  page.on("console", (m) => {
    if (m.type() === "error") report.consoleErrors.push(m.text().slice(0, 600));
  });
  await page.locator('[data-workspace-shell="true"]').waitFor({ timeout: 60_000 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await requiet();
  await page.waitForTimeout(1500);
  return { app, page, pid, requiet };
}

async function pinToggles(page, workspaceKey) {
  await page.evaluate((key) => {
    localStorage.setItem("zaicode-ui-prefs-v1", JSON.stringify({ autoRetry: false, autoRetryMaxAttempts: 1 }));
    localStorage.setItem("zaicode-auto-goal-v1", JSON.stringify({ off: { [key]: true } }));
  }, workspaceKey);
  await page.reload();
  await page.locator('[data-workspace-shell="true"]').waitFor({ timeout: 60_000 });
  await page.setViewportSize({ width: 1280, height: 900 });
  const goal = page.locator('button[title^="Auto-Goal"], button[aria-label^="Auto-Goal"]').first();
  if (await goal.count()) {
    const title = await goal.getAttribute("title");
    if (/on/i.test(title ?? "")) {
      await goal.click();
      await page.waitForTimeout(600);
    }
  }
  const settled = await settle(page);
  const toggles = await page.evaluate(() => ({
    goal: [...document.querySelectorAll("button")].map((b) => b.getAttribute("title")).filter((t) => t && /Auto-Goal/i.test(t)),
    retry: [...document.querySelectorAll("button")].map((b) => b.getAttribute("title")).filter((t) => t && /auto retry/i.test(t)),
  }));
  return { ...toggles, settled };
}

/** A restored session may resume its unfinished turn; settle it before a new send. */
async function settle(page, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await page.evaluate(() => document.body.innerText);
    if (!/\bStop\b/.test(body) && !/Working for/.test(body)) return true;
    await page.getByRole("button", { name: /^Stop/ }).first().click().catch(() => {});
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function runTurn(page, text, mode, cap) {
  state.mode = mode;
  const before = state.requests.length;
  const started = Date.now();
  const input = page.getByTestId("v4-composer-input");
  await input.click();
  await input.fill(text);
  await page.keyboard.press("Enter");
  let sawStop = false;
  let capped = null;
  for (let i = 0; i < 75; i++) {
    if (state.requests.length - before > cap) {
      capped = state.requests.length - before;
      await page.getByRole("button", { name: /^Stop/ }).first().click().catch(() => {});
      break;
    }
    const body = await page.evaluate(() => document.body.innerText);
    if (/\bStop\b/.test(body)) sawStop = true;
    if (sawStop && !/\bStop\b/.test(body) && !/Working for/.test(body)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await page.waitForTimeout(2500);
  const settledAfter = await settle(page, 30_000);
  const body = await page.evaluate(() => document.body.innerText);
  return {
    mode,
    settledAfter,
    text,
    sawStop,
    capped,
    elapsedMs: Date.now() - started,
    requests: state.requests.length - before,
    schemaFault: /frameAssemblyInvalidPayload|unrecognized_keys|schemaIssue/i.test(body),
    committedPartial: body.includes("partial answer"),
    sawCleanAnswer: body.includes("clean answer"),
  };
}

function readTurnFailures() {
  const dir = path.join(profile, ".zcode", "cli", "log");
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
    for (const line of fs.readFileSync(path.join(dir, name), "utf8").split("\n")) {
      if (!line.includes('"turn.failed"')) continue;
      try {
        const entry = JSON.parse(line);
        const found = [];
        const collect = (node, depth) => {
          if (!node || typeof node !== "object" || depth > 10) return;
          if ("streamOutputCommitted" in node || "errorPhase" in node) found.push(node);
          for (const value of Object.values(node)) collect(value, depth + 1);
        };
        collect(entry, 0);
        const a = found.find((n) => "streamOutputCommitted" in n) ?? found[0] ?? {};
        out.push({
          event: entry.event ?? null,
          reason: a.reason ?? null,
          hasField: "streamOutputCommitted" in a,
          streamOutputCommitted: a.streamOutputCommitted,
          commitProvenance: a.commitProvenance ?? null,
          errorPhase: a.errorPhase ?? null,
        });
      } catch {}
    }
  }
  return out;
}

async function turnIn(workspace, tag, mode, text, cap = 2) {
  const session = await launch(workspace);
  try {
    const pinned = await pinToggles(session.page, workspace);
    const turn = await runTurn(session.page, text, mode, cap);
    await session.page.screenshot({ path: path.join(outDir, `${tag}.png`) });
    return { workspace, pinned, turn };
  } finally {
    try { await session.app.close(); } catch {}
    killTree(session.pid);
  }
}

/** Reopen a workspace and click the stored task; returns what the client replayed. */
async function replayIn(workspace, title, tag) {
  const session = await launch(workspace);
  try {
    const list = session.page.locator('[data-testid="task-list"]');
    await session.page.waitForTimeout(4000);
    const rows = await list.getByText(new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")).count();
    let listText = "";
    try { listText = (await list.innerText()).slice(0, 400); } catch {}
    if (rows) {
      await list.getByText(new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")).first().click().catch(() => {});
      await session.page.waitForTimeout(4000);
    }
    await session.page
      .waitForFunction((needle) => document.body.innerText.includes(needle), title, { timeout: 30_000 })
      .catch(() => {});
    const body = await session.page.evaluate(() => document.body.innerText);
    await session.page.screenshot({ path: path.join(outDir, `${tag}.png`) });
    return {
      rows,
      listText,
      replayed: body.includes(title),
      sawPartial: body.includes("partial answer"),
      sawCleanAnswer: body.includes("clean answer"),
      schemaFault: /frameAssemblyInvalidPayload|unrecognized_keys|schemaIssue/i.test(body),
    };
  } finally {
    try { await session.app.close(); } catch {}
    killTree(session.pid);
  }
}

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  seedProviderConfig(server.address().port);
  const projectOne = path.join(profile, "project-one");
  const projectTwo = path.join(profile, "project-two");
  fs.mkdirSync(projectOne, { recursive: true });
  fs.mkdirSync(projectTwo, { recursive: true });
  report.projects = { projectOne, projectTwo };

  try {
    report.scenarios.A = await turnIn(projectOne, "A", "stream-then-abort", TITLES.A);
    report.scenarios.B = await turnIn(projectOne, "B", "fail-before-stream", TITLES.B);
    report.scenarios.C = await turnIn(projectTwo, "C", "clean", TITLES.C);
    report.scenarios.cold = await replayIn(projectOne, TITLES.A, "cold-project-one");
    report.scenarios.secondProject = await replayIn(projectTwo, TITLES.C, "cold-project-two");
  } catch (error) {
    report.error = String(error?.stack ?? error).slice(0, 3000);
  } finally {
    server.close();
  }

  report.turnFailures = readTurnFailures();
  const failures = report.turnFailures;
  report.assertions = {
    A_recordsCommittedOutput: failures.some((f) => f.streamOutputCommitted === true),
    A_commitProvenancePartialText: failures.some((f) => f.commitProvenance === "PARTIAL_TEXT"),
    B_neverClaimsCommitted: failures.filter((f) => f.streamOutputCommitted !== undefined).every((f) => f.streamOutputCommitted !== true),
    A_noSchemaFault: report.scenarios.A?.turn?.schemaFault === false,
    B_noSchemaFault: report.scenarios.B?.turn?.schemaFault === false,
    C_secondProjectAnswered: report.scenarios.C?.turn?.sawCleanAnswer === true,
    C_noSchemaFault: report.scenarios.C?.turn?.schemaFault === false,
    coldProjectOne_listsTask: (report.scenarios.cold?.rows ?? 0) > 0,
    coldProjectOne_replays: report.scenarios.cold?.replayed === true,
    coldProjectOne_keepsCommittedPartial: report.scenarios.cold?.sawPartial === true,
    coldProjectOne_noSchemaFault: report.scenarios.cold?.schemaFault === false,
    coldProjectTwo_listsOwnTask: (report.scenarios.secondProject?.rows ?? 0) > 0,
    coldProjectTwo_replaysClean: report.scenarios.secondProject?.replayed === true,
    coldProjectTwo_noSchemaFault: report.scenarios.secondProject?.schemaFault === false,
    noRendererPageErrors: report.pageErrors.length === 0,
  };
  report.ok = Object.values(report.assertions).every(Boolean);
  fs.writeFileSync(path.join(outDir, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    ok: report.ok,
    executableSha256: report.executableSha256,
    asarSha256: report.asarSha256,
    profile,
    assertions: report.assertions,
    A: report.scenarios.A?.turn,
    B: report.scenarios.B?.turn,
    C: report.scenarios.C?.turn,
    coldOne: report.scenarios.cold,
    coldTwo: report.scenarios.secondProject,
    failures,
    pageErrors: report.pageErrors.slice(0, 4),
    consoleErrors: report.consoleErrors.slice(0, 4),
    error: report.error,
  }, null, 2).slice(0, 9000));
  process.exit(report.ok ? 0 : 1);
})();
