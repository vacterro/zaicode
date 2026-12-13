// Cold restart in the default conversation (no project selected): one stored
// session must replay on its initial snapshot after the process restarts.
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const executablePath = path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "t509-R-"));
const out = path.resolve(__dirname, "../.t509-acceptance");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
const title = "t509 R: cold restart";

const state = { requests: 0 };
const server = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    state.requests += 1;
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "t509-streamer" }], object: "list" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(`data: ${JSON.stringify({ id: "t509", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "partial answer " } }] })}\n\n`);
    setTimeout(() => req.socket.destroy(), 200);
  });
});

function seed() {
  const cfg = {
    schemaVersion: 1,
    config: {
      providerOrder: ["t509fake"],
      providerConfigRules: { providerRules: [{ providerId: "t509fake", providerName: "T509 Fake", enabled: true, config: { group: "standard-personal", access: { type: "api-key", apiKey: "t509-fake-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, personalModelIds: ["t509-streamer"], modelOrder: ["t509-streamer"] } }] },
      modelConfigRules: { providerModelRules: [{ providerId: "t509fake", modelId: "t509-streamer", config: {} }], manualProviderModelRules: [] },
    },
  };
  for (const root of [".zaicode", ".zcode"]) {
    fs.mkdirSync(path.join(profile, root, "v2"), { recursive: true });
    fs.writeFileSync(path.join(profile, root, "v2", "provider_config.json"), JSON.stringify(cfg, null, 2));
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {}
}

async function launch() {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t509 R ${path.basename(profile)}`,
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
  const app = await _electron.launch({ executablePath, args: [`--user-data-dir=${profile}`, ...QUIET_LAUNCH_ARGS], cwd: profile, env, timeout: 90_000 });
  const requiet = installQuietWindows(app);
  const pid = app.process().pid;
  let page;
  for (let i = 0; i < 120; i++) {
    page = app.windows().find((p) => p.url().includes("/out/renderer/index.html"));
    if (page) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await page.locator('[data-workspace-shell="true"]').waitFor({ timeout: 60_000 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await requiet();
  await page.waitForTimeout(1500);
  return { app, page, pid };
}

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  seed();
  const report = { profile, title };
  let s = await launch();
  try {
    const { page } = s;
    await page.evaluate(() => {
      localStorage.setItem("zaicode-ui-prefs-v1", JSON.stringify({ autoRetry: false, autoRetryMaxAttempts: 1 }));
      localStorage.setItem("zaicode-auto-goal-v1", JSON.stringify({ off: {} }));
    });
    await page.reload();
    await page.locator('[data-workspace-shell="true"]').waitFor({ timeout: 60_000 });
    await page.setViewportSize({ width: 1280, height: 900 });
    const goal = page.locator('button[title^="Auto-Goal"], button[aria-label^="Auto-Goal"]').first();
    if (await goal.count()) {
      const t = await goal.getAttribute("title");
      if (/on/i.test(t ?? "")) await goal.click();
    }
    const input = page.getByTestId("v4-composer-input");
    await input.click();
    await input.fill(title);
    await page.keyboard.press("Enter");
    for (let i = 0; i < 40; i++) {
      if (state.requests > 2) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    await page.getByRole("button", { name: /^Stop/ }).first().click().catch(() => {});
    await page.waitForTimeout(4000);
    report.firstRun = { requests: state.requests, body: (await page.evaluate(() => document.body.innerText)).slice(-1200) };
    await page.screenshot({ path: path.join(out, "cold-first.png") });
  } finally {
    try { await s.app.close(); } catch {}
    killTree(s.pid);
  }

  s = await launch();
  try {
    const { page } = s;
    await page.waitForTimeout(3000);
    const task = page.locator('[data-testid="task-list"]').getByText(new RegExp(title, "i")).first();
    report.taskRows = await page.locator('[data-testid="task-list"]').getByText(new RegExp(title, "i")).count();
    if (report.taskRows) {
      await task.click().catch(() => {});
      await page.waitForTimeout(4000);
    }
    await page.waitForFunction((t) => document.body.innerText.includes(t), title, { timeout: 30_000 }).catch(() => {});
    const body = await page.evaluate(() => document.body.innerText);
    report.secondRun = {
      replayed: body.includes(title),
      sawPartial: body.includes("partial answer"),
      schemaFault: /frameAssemblyInvalidPayload|unrecognized_keys|schemaIssue/i.test(body),
      body: body.slice(-1800),
    };
    await page.screenshot({ path: path.join(out, "cold-second.png") });
  } finally {
    try { await s.app.close(); } catch {}
    killTree(s.pid);
    server.close();
  }
  fs.writeFileSync(path.join(out, "cold-restart.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ taskRows: report.taskRows, secondRun: { ...report.secondRun, body: undefined } }, null, 2));
})();
