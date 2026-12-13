/* eslint-disable max-lines -- one measurement owner: B01..B20 scenarios and their shared sampler/launch helpers change together; splitting them would duplicate the stub and the cleanup contract. */
/**
 * ZAICODE performance matrix — B01..B20 from SRC-540 §15.
 *
 * Runs the same bounded scenario set against one packaged generation and emits
 * JSON measurements (machine CPU, app CPU/RSS/process count, event-loop delay,
 * provider calls, scenario-specific timings). Repeating the run on another
 * executable produces the paired before/after columns.
 *
 * Usage:
 *   node zaicode-perf-matrix.cjs <ZAICODE.exe> <out.json> [--only B01,B02] [--strict] [--soak-ms 120000]
 *
 * Never writes outside the output file and disposable profiles.
 */

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");
const { openZaicodeDirector } = require("./zaicode-surface.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const outputPath = path.resolve(positional[1] ?? path.join(os.tmpdir(), "zaicode-perf-matrix.json"));
const only = (() => {
  const at = process.argv.indexOf("--only");
  return at >= 0 ? new Set(process.argv[at + 1].split(",")) : null;
})();
const strict = process.argv.includes("--strict");
const soakMs = (() => {
  const at = process.argv.indexOf("--soak-ms");
  return at >= 0 ? Number(process.argv[at + 1]) : 120_000;
})();
// --renderer-profile DIR: a CDP CPU profile of the main renderer for every
// sampled window, written as DIR/<n>.cpuprofile (symbolicate with the hidden
// out/renderer/assets/*.map of the same build).
const rendererProfileDir = (() => {
  const at = process.argv.indexOf("--renderer-profile");
  return at >= 0 ? path.resolve(process.argv[at + 1]) : null;
})();
let rendererProfileCount = 0;

const MODEL_ID = "SAIFREN";
const PROVIDER_ID = "perf-stub";

// ── statistics ─────────────────────────────────────────────────────────────
const quantile = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
};
const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const stat = (values) => ({
  n: values.length,
  mean: mean(values),
  p95: quantile(values, 0.95),
  peak: values.length ? Math.max(...values) : null,
});
const round = (value) => (value === null || value === undefined ? null : Math.round(value * 100) / 100);

function machineCpuTotals() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

// ── profile + provider ─────────────────────────────────────────────────────
function profileEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE perf ${path.basename(profile)}`,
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

function prepareProfile(profile, recentProjects = [], contextLimit = 200000, suffix = "base") {
  for (const dir of [profile, path.join(profile, "AppData", "Roaming"), path.join(profile, "AppData", "Local")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(profile, ".zaicode", "v2"), { recursive: true });
  const settingFile = path.join(profile, ".zcode", "v2", "setting.json");
  fs.mkdirSync(path.dirname(settingFile), { recursive: true });
  let setting = {};
  try {
    setting = JSON.parse(fs.readFileSync(settingFile, "utf8"));
  } catch {
    setting = {};
  }
  setting.recentProjects = [...new Set(recentProjects)].slice(0, 10);
  setting.lastWorkspaceSession = [...new Set(recentProjects)].slice(0, 10)
    .map((workspacePath) => ({ kind: "local", workspacePath, workspacePurpose: "project" }));
  setting.lastActiveTabIndex = 0;
  setting.autoGoal = false;
  setting.autoRetry = false;
  fs.writeFileSync(settingFile, JSON.stringify(setting, null, 2));
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  const configFile = path.join(profile, ".zaicode", "v2", "config.json");
  fs.writeFileSync(configFile, JSON.stringify({
    provider: {
      [PROVIDER_ID]: {
        id: PROVIDER_ID,
        name: "PERF loopback",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: `__BASE_URL__`, apiKey: "perf-stub-key" },
        models: {
          [MODEL_ID]: {
            id: MODEL_ID,
            name: "PERF stub",
            attachment: true,
            tool_call: true,
            limit: { context: contextLimit, output: 8192 },
            modalities: { input: ["text"], output: ["text"] },
            kinds: ["openai-compatible"],
            defaultKind: "openai-compatible",
          },
        },
      },
    },
  }, null, 2));
  return { suffix, settingFile, configFile };
}

function bindStubUrl(profile, baseUrl) {
  const file = path.join(profile, ".zaicode", "v2", "config.json");
  const text = fs.readFileSync(file, "utf8").replace("__BASE_URL__", baseUrl);
  fs.writeFileSync(file, text);
}

function startStub({ delayFirstMs = 0, failFirst = 0, failAll = false, toolSleepMs = 5_000 } = {}) {
  const state = {
    port: 0,
    baseUrl: "",
    requests: 0,
    firstChunkDelays: [],
    toolCalls: 0,
    failFirst,
    failAll,
    server: null,
    closedAt: null,
  };
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: MODEL_ID, object: "model" }] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const index = state.requests++;
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (state.failAll || index < state.failFirst) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "perf fixture transient failure", type: "server_error" } }));
      return;
    }
    const transcript = JSON.stringify(body.messages ?? []);
    const wantsBuild = transcript.includes("PERF_BUILD") &&
      body.tools?.some((tool) => tool.function?.name === "Bash");
    const wantsSlowTool = transcript.includes("PERF_SLOW_TOOL") &&
      body.tools?.some((tool) => tool.function?.name === "Bash");
    const startAt = performance.now();
    let firstChunk = false;
    const writeDelta = (delta, finish = null) => {
      if (!firstChunk) {
        firstChunk = true;
        state.firstChunkDelays.push(Math.round(performance.now() - startAt));
      }
      res.write("data: " + JSON.stringify({
        id: `chatcmpl-perf-${index}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? MODEL_ID,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + "\n\n");
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (index === 0 && delayFirstMs > 0) await sleep(delayFirstMs);
    writeDelta({ role: "assistant", content: "" });
    if ((wantsBuild || wantsSlowTool) && !transcript.includes('"tool_call_id"')) {
      state.toolCalls++;
      const command = wantsBuild
        ? "node --test slow.test.mjs"
        : `node -e "setTimeout(()=>console.log(1),${toolSleepMs})"`;
      writeDelta({
        tool_calls: [{
          index: 0,
          id: "call_perf_bash",
          type: "function",
          function: { name: "Bash", arguments: JSON.stringify({ command, description: wantsBuild ? "PERF build" : "PERF slow tool" }) },
        }],
      });
      writeDelta({}, "tool_calls");
    } else {
      writeDelta({ content: transcript.includes("PERF_SLOW_TOOL") || transcript.includes("PERF_BUILD") ? "PERF slow tool done." : "PERF answer completed." });
      writeDelta({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  state.server = server;
  server.on("connection", (socket) => socket.unref());
  state.start = () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    state.port = server.address().port;
    state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
    server.unref();
    resolve(state);
  }));
  state.close = () => new Promise((resolve) => server.close(resolve));
  return state;
}

// ── launch + sampler ───────────────────────────────────────────────────────
const activeHandles = new Set();

async function launch(profile, workspaces) {
  const args = [`--user-data-dir=${profile}`];
  if (workspaces.length) args.push("--open-workspace", workspaces[0]);
  const app = await _electron.launch({
    executablePath,
    args: [...args, ...QUIET_LAUNCH_ARGS],
    cwd: profile,
    env: profileEnv(profile),
    timeout: 120_000,
  });
  installQuietWindows(app);
  const deadline = Date.now() + 120_000;
  let page;
  while (!page && Date.now() < deadline) {
    page = app.windows().find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(250);
  }
  assert.ok(page, "the packaged app opens its main window");
  await page.waitForFunction(() => document.body.classList.contains("zcode-startup-ready"), null, { timeout: 180_000 });
  const handle = { app, page, pid: app.process().pid };
  activeHandles.add(handle);
  return handle;
}

async function shutdown(handle) {
  if (!handle) return;
  activeHandles.delete(handle);
  try {
    await Promise.race([handle.app.close(), sleep(12_000)]);
  } catch {
    // best effort
  }
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(handle.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // the tree may already be gone
  }
  await sleep(1_000);
}

class Sampler {
  constructor(app, intervalMs = 500) {
    this.app = app;
    this.intervalMs = intervalMs;
    this.timer = undefined;
    this.samples = [];
    this.previous = machineCpuTotals();
    this.profiler = null;
  }

  async sample() {
    const current = machineCpuTotals();
    const idleDelta = current.idle - this.previous.idle;
    const totalDelta = current.total - this.previous.total;
    this.previous = current;
    let electron = null;
    try {
      electron = await this.app.evaluate(({ app }) => {
        const metrics = app.getAppMetrics();
        return {
          cpu: metrics.reduce((sum, item) => sum + item.cpu.percentCPUUsage, 0),
          rss: metrics.reduce((sum, item) => sum + item.memory.workingSetSize * 1024, 0),
          procs: metrics.length,
        };
      });
    } catch {
      electron = null;
    }
    this.samples.push({
      at: Date.now(),
      machineCpu: totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 10000) / 100 : null,
      electron,
    });
  }

  start() {
    this.timer = setInterval(() => void this.sample(), this.intervalMs);
    void this.sample();
    const page = rendererProfileDir && [...activeHandles].find((handle) => handle.app === this.app)?.page;
    if (page) {
      this.profiler = page.context().newCDPSession(page).then(async (cdp) => {
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
        await cdp.send("Profiler.start");
        return cdp;
      }).catch(() => null);
    }
    return this;
  }

  async stopProfile() {
    const cdp = await this.profiler;
    if (!cdp) return null;
    try {
      const { profile } = await cdp.send("Profiler.stop");
      fs.mkdirSync(rendererProfileDir, { recursive: true });
      const file = path.join(rendererProfileDir, `${++rendererProfileCount}.cpuprofile`);
      fs.writeFileSync(file, JSON.stringify(profile));
      const ids = new Map(profile.nodes.map((node) => [node.id, node.callFrame.functionName]));
      let busyUs = 0;
      let totalUs = 0;
      profile.samples.forEach((id, index) => {
        const delta = profile.timeDeltas[index] ?? 0;
        totalUs += delta;
        if (ids.get(id) !== "(idle)") busyUs += delta;
      });
      return { file, busyMs: Math.round(busyUs / 1000), sampledMs: Math.round(totalUs / 1000) };
    } catch {
      return null;
    }
  }

  async stop() {
    clearInterval(this.timer);
    const rendererProfile = await this.stopProfile();
    await this.sample();
    const machine = this.samples.map((sample) => sample.machineCpu).filter((value) => value !== null);
    const electron = this.samples.map((sample) => sample.electron).filter(Boolean);
    return {
      durationMs: this.samples.length > 1 ? this.samples.at(-1).at - this.samples[0].at : 0,
      machineCpu: { n: machine.length, mean: round(mean(machine)), p95: round(quantile(machine, 0.95)), peak: round(machine.length ? Math.max(...machine) : null) },
      appCpu: stat(electron.map((sample) => sample.cpu)).n ? roundStat(stat(electron.map((sample) => sample.cpu))) : { n: 0, mean: null, p95: null, peak: null },
      appRssBytes: roundStat(stat(electron.map((sample) => sample.rss))),
      processCount: roundStat(stat(electron.map((sample) => sample.procs))),
      samples: this.samples.length,
      ...(rendererProfile ? { rendererProfile } : {}),
    };
  }
}

const roundStat = (value) => ({
  n: value.n,
  mean: round(value.mean),
  p95: round(value.p95),
  peak: round(value.peak),
});

async function eventLoopDelay(app) {
  try {
    return await app.evaluate(async () => new Promise((resolve) => {
      const target = 50;
      const lateness = [];
      let previous = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        lateness.push(Math.max(0, now - previous - target));
        previous = now;
      }, target);
      setTimeout(() => {
        clearInterval(timer);
        lateness.sort((a, b) => a - b);
        resolve(Math.round(lateness[Math.floor(lateness.length * 0.95)] ?? 0));
      }, 2500);
    }));
  } catch {
    return null;
  }
}

// ── UI helpers ─────────────────────────────────────────────────────────────
async function openChat(page) {
  const input = page.getByTestId("v4-composer-input").first();
  if (await input.count()) return;
  const row = page.locator('[data-testid^="workspace-item-"]').first();
  if (await row.count()) {
    await row.click({ timeout: 15_000 });
    await page.getByTestId("v4-composer-input").first().waitFor({ timeout: 30_000 });
  }
}

async function ensureModel(page) {
  const modelTrigger = page.getByTestId("chat-model-select-trigger").first();
  if (!(await modelTrigger.count())) return false;
  await modelTrigger.click({ timeout: 15_000 });
  const stubModel = page.getByTestId(`chat-model-select-item-custom:${PROVIDER_ID}:${MODEL_ID}`);
  await stubModel.click({ timeout: 15_000 });
  await page.keyboard.press("Escape");
  return true;
}

async function submitTurn(page, text, { selectModel = true } = {}) {
  await openChat(page);
  const input = page.getByTestId("v4-composer-input").first();
  if (selectModel) await ensureModel(page);
  await input.click();
  await input.fill(text);
  await page.keyboard.press("Enter");
}

async function waitForText(page, text, timeout = 180_000) {
  await page.getByText(text, { exact: true }).last().waitFor({ timeout });
}

// ── scenarios ──────────────────────────────────────────────────────────────
async function scenarioStartup(name, reuseProfile) {
  const profile = reuseProfile ?? fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspace = path.join(profile, "Perf Fixture");
  if (!reuseProfile) {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "README.md"), "# perf fixture\n");
    prepareProfile(profile, [workspace]);
    bindStubUrl(profile, "http://127.0.0.1:9/v1");
  }
  const sampler = new Sampler(null);
  const machine = [];
  const poll = setInterval(() => {
    const current = machineCpuTotals();
    const idle = current.idle - sampler.previous.idle;
    const total = current.total - sampler.previous.total;
    sampler.previous = current;
    machine.push(total > 0 ? Math.round((1 - idle / total) * 10000) / 100 : null);
  }, 250);
  const startedAt = performance.now();
  const handle = await launch(profile, [workspace]);
  const readyMs = Math.round(performance.now() - startedAt);
  clearInterval(poll);
  const loop = await eventLoopDelay(handle.app);
  await sleep(2_000);
  const appMetrics = await handle.app.evaluate(({ app }) => {
    const metrics = app.getAppMetrics();
    return {
      cpu: metrics.reduce((sum, item) => sum + item.cpu.percentCPUUsage, 0),
      rss: metrics.reduce((sum, item) => sum + item.memory.workingSetSize * 1024, 0),
      procs: metrics.length,
    };
  });
  await shutdown(handle);
  return {
    id: name,
    ok: true,
    readyMs,
    startupMachineCpu: stat(machine.filter((value) => value !== null)),
    readyAppCpu: appMetrics.cpu,
    readyAppRssBytes: appMetrics.rss,
    readyProcessCount: appMetrics.procs,
    mainEventLoopP95Ms: loop,
    profile,
  };
}

async function scenarioIdle(name, { projects = 1, hidden = false, minimized = false, sidebar = "detailed", ms = 12_000, soak = false } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspaces = Array.from({ length: projects }, (_, index) => path.join(profile, `Perf Project ${index + 1}`));
  for (const workspace of workspaces) {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "README.md"), `# perf project ${workspace}\n`);
  }
  prepareProfile(profile, workspaces);
  bindStubUrl(profile, "http://127.0.0.1:9/v1");
  const handle = await launch(profile, workspaces);
  const page = handle.page;
  await page.evaluate((mode) => {
    const key = "zaicode-sidebar-prefs-v1";
    const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...stored, resourceIndicators: mode }));
  }, sidebar);
  await page.reload();
  await page.waitForFunction(() => document.body.classList.contains("zcode-startup-ready"), null, { timeout: 120_000 });
  if (hidden) {
    const row = page.locator('[data-testid^="workspace-item-"]').first();
    if (await row.count()) {
      await row.click();
      await sleep(1_000);
    }
  }
  if (minimized) {
    await handle.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().includes("/out/renderer/index.html"));
      win?.minimize();
    });
  }
  const sampler = new Sampler(handle.app).start();
  await sleep(soak ? soakMs : ms);
  const measured = await sampler.stop();
  const loop = await eventLoopDelay(handle.app);
  const selected = await handle.app.evaluate(async ({ BrowserWindow }) => {
    try {
      const windows = BrowserWindow.getAllWindows().length;
      return windows;
    } catch {
      return null;
    }
  });
  await shutdown(handle);
  return { id: name, ok: true, ...measured, mainEventLoopP95Ms: loop, windows: selected, projects, sidebar, hidden, minimized };
}

async function scenarioTurn(name, { slowTool = false, delayFirstMs = 0, failFirst = 0, timeout = 30_000 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspace = path.join(profile, "Perf Executor");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# perf executor fixture\n");
  prepareProfile(profile, [workspace]);
  const stub = await startStub({ delayFirstMs, failFirst }).start();
  bindStubUrl(profile, stub.baseUrl);
  const handle = await launch(profile, [workspace]);
  const page = handle.page;
  const sampler = new Sampler(handle.app).start();
  const startedAt = performance.now();
  let error = null;
  try {
    await submitTurn(page, slowTool ? "PERF_SLOW_TOOL run the slow command" : "PERF turn please answer");
    await waitForText(page, slowTool ? "PERF slow tool done." : "PERF answer completed.", timeout);
  } catch (caught) {
    error = String(caught).split("\n")[0];
  }
  const turnMs = Math.round(performance.now() - startedAt);
  await sleep(2_000);
  const measured = await sampler.stop();
  await shutdown(handle);
  await stub.close();
  return {
    id: name,
    ok: error === null,
    error,
    turnMs,
    providerRequests: stub.requests,
    providerFirstChunkDelaysMs: stub.firstChunkDelays,
    toolCalls: stub.toolCalls,
    ...measured,
  };
}

async function scenarioMonitor(name, open) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspace = path.join(profile, "Perf Monitor");
  fs.mkdirSync(workspace, { recursive: true });
  prepareProfile(profile, [workspace]);
  bindStubUrl(profile, "http://127.0.0.1:9/v1");
  const handle = await launch(profile, [workspace]);
  const page = handle.page;
  // Activate the same shared consumer the SAIHOME card uses. Waiting for the
  // card itself adds UI-render variance to a sampling benchmark.
  await page.evaluate(() => window.zcode.setResourceUsageSamplingActive(true));
  await sleep(500);
  const sampler = new Sampler(handle.app).start();
  let resourcePage = null;
  if (open) {
    await page.evaluate(() => window.zcode.executeDesktopCommand("openResourceManager"));
    const deadline = Date.now() + 15_000;
    while (!resourcePage && Date.now() < deadline) {
      resourcePage = handle.app.windows().find((window) => window.url().includes("resource-manager.html"));
      if (!resourcePage) await sleep(150);
    }
    assert.ok(resourcePage, "Resource Manager window opens");
    await resourcePage.getByTestId("resource-manager").waitFor({ timeout: 15_000 });
  }
  const reads = [];
  const readErrors = [];
  for (let index = 0; index < 14; index += 1) {
    const at = performance.now();
    try {
      const read = resourcePage
        ? await resourcePage.evaluate(() => window.resourceManager.getSnapshot())
        : await page.evaluate(() => window.zcode.getResourceUsageSnapshot());
      reads.push({ ms: Math.round(performance.now() - at), sampledAt: read.sampledAt });
    } catch (error) {
      readErrors.push(String(error).split("\n")[0].slice(0, 160));
    }
    await sleep(1_000);
  }
  const measured = await sampler.stop();
  const distinct = new Set(reads.map((read) => read.sampledAt)).size;
  const latencies = reads.map((read) => read.ms);
  await page.evaluate(() => window.zcode.setResourceUsageSamplingActive(false)).catch(() => undefined);
  if (resourcePage) await resourcePage.close();
  await shutdown(handle);
  return {
    id: name,
    ok: readErrors.length === 0,
    error: readErrors[0] ?? null,
    open,
    distinctSnapshots: distinct,
    readErrors: readErrors.length,
    readLatencyMs: { mean: round(mean(latencies)), p95: round(quantile(latencies, 0.95)), peak: latencies.length ? Math.max(...latencies) : null },
    ...measured,
  };
}

async function scenarioLongConversation(name, turns = 20) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspace = path.join(profile, "Perf Long");
  fs.mkdirSync(workspace, { recursive: true });
  prepareProfile(profile, [workspace]);
  const stub = await startStub().start();
  bindStubUrl(profile, stub.baseUrl);
  const handle = await launch(profile, [workspace]);
  const page = handle.page;
  let error = null;
  const buildStarted = performance.now();
  try {
    await openChat(page);
    await ensureModel(page);
    for (let index = 0; index < turns; index += 1) {
      await submitTurn(page, `PERF recall turn ${index}`, { selectModel: false });
      // The loopback answer is immediate; a fixed slice keeps the turn count
      // stable without depending on virtualized row identity.
      await sleep(1_200);
    }
    assert.ok(stub.requests >= turns, `the stub served ${stub.requests} requests for ${turns} turns`);
  } catch (caught) {
    error = String(caught).split("\n")[0];
  }
  const buildMs = Math.round(performance.now() - buildStarted);
  const sampler = new Sampler(handle.app).start();
  for (let index = 0; index < 12; index += 1) {
    await page.mouse.wheel(0, index % 2 ? -2_400 : 2_400);
    await sleep(800);
  }
  const measured = await sampler.stop();
  const loop = await eventLoopDelay(handle.app);
  await shutdown(handle);
  await stub.close();
  return { id: name, ok: error === null, error, turns, buildMs, providerRequests: stub.requests, ...measured, mainEventLoopP95Ms: loop };
}

async function scenarioSwitching(name, projects = 4, switches = 12) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspaces = Array.from({ length: projects }, (_, index) => path.join(profile, `Perf Switch ${index + 1}`));
  for (const workspace of workspaces) {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "README.md"), `# perf switch ${workspace}\n`);
  }
  prepareProfile(profile, workspaces);
  bindStubUrl(profile, "http://127.0.0.1:9/v1");
  const handle = await launch(profile, []);
  const page = handle.page;
  const rows = page.locator('[data-testid^="workspace-item-"]');
  const rowDeadline = Date.now() + 30_000;
  while (Date.now() < rowDeadline && (await rows.count()) < projects) await sleep(300);
  const rowCount = await rows.count();
  assert.ok(rowCount >= 2, `the ${projects} seeded projects opened as workspace rows (saw ${rowCount})`);
  const sampler = new Sampler(handle.app).start();
  for (let index = 0; index < switches; index += 1) {
    await rows.nth(index % rowCount).click({ timeout: 10_000 });
    await sleep(400);
  }
  const measured = await sampler.stop();
  const loop = await eventLoopDelay(handle.app);
  await shutdown(handle);
  return { id: name, ok: true, projects, rowCount, switches, ...measured, mainEventLoopP95Ms: loop };
}

async function scenarioMulti(name, { projects = 4, workload = "slow" } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspaces = Array.from({ length: projects }, (_, index) => path.join(profile, `Perf Multi ${index + 1}`));
  for (const workspace of workspaces) {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "README.md"), `# perf multi ${workspace}\n`);
    if (workload === "compile") {
      fs.writeFileSync(path.join(workspace, "slow.test.mjs"), [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("slow build", async () => { const until = Date.now() + 18_000; while (Date.now() < until) {} assert.ok(true); });',
        "",
      ].join("\n"));
    }
  }
  prepareProfile(profile, workspaces);
  const stub = await startStub({ toolSleepMs: 25_000 }).start();
  bindStubUrl(profile, stub.baseUrl);
  const handle = await launch(profile, []);
  const page = handle.page;
  const rows = page.locator('[data-testid^="workspace-item-"]');
  const rowDeadline = Date.now() + 30_000;
  while (Date.now() < rowDeadline && (await rows.count()) < projects) await sleep(300);
  const rowCount = await rows.count();
  assert.ok(rowCount >= projects, `the ${projects} seeded projects opened as workspace rows (saw ${rowCount})`);
  const prompt = workload === "compile"
    ? "PERF_BUILD run the build"
    : "PERF_SLOW_TOOL run the slow command";
  const sampler = new Sampler(handle.app).start();
  const submittedAt = [];
  const rowIds = (await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid"))))
    .filter(Boolean).slice(0, projects);
  for (const rowId of rowIds) {
    await page.getByTestId(rowId).click({ timeout: 10_000 });
    await sleep(400);
    const before = stub.toolCalls;
    const start = performance.now();
    await submitTurn(page, prompt);
    submittedAt.push(Math.round(performance.now() - start));
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && stub.toolCalls === before) await sleep(200);
  }
  await sleep(16_000);
  const measured = await sampler.stop();
  const started = stub.toolCalls;
  await shutdown(handle);
  await stub.close();
  return {
    id: name,
    ok: started >= Math.min(projects, rowCount),
    error: started >= Math.min(projects, rowCount) ? null : `only ${started} executor turns reached a tool call`,
    projects,
    rowCount,
    workload,
    executorToolsStarted: started,
    submitLatencyMs: submittedAt,
    providerRequests: stub.requests,
    ...measured,
  };
}

function hostChildPids(profile) {
  const escaped = profile.replace(/'/g, "''");
  const script = [
    `$ErrorActionPreference = "SilentlyContinue"`,
    `Get-CimInstance Win32_Process |`,
    `  Where-Object { $_.CommandLine -like "*${escaped}*" -and $_.CommandLine -match "--type=utility" -and $_.CommandLine -match "NodeService" } |`,
    `  Select-Object -ExpandProperty ProcessId`,
  ].join("\n");
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true, encoding: "utf8" })
      .split(/\r?\n/).map((line) => Number(line.trim())).filter((value) => Number.isInteger(value) && value > 0);
  } catch {
    return [];
  }
}

async function scenarioHostRestart(name) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspace = path.join(profile, "Perf Restart");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# perf restart fixture\n");
  prepareProfile(profile, [workspace]);
  const stub = await startStub().start();
  bindStubUrl(profile, stub.baseUrl);
  const handle = await launch(profile, [workspace]);
  const page = handle.page;
  // Establish the session and its model choice before the restart so the
  // recovery measurement is about the Host, not about first-turn setup.
  await submitTurn(page, "PERF before host restart");
  await waitForText(page, "PERF answer completed.", 90_000);
  const before = hostChildPids(profile);
  assert.ok(before.length > 0, `the app owns a NodeService child before the restart (saw ${before.length})`);
  const sampler = new Sampler(handle.app).start();
  const restartStarted = performance.now();
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(before[0]), "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // the child may already be gone
  }
  let restartMs = null;
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const after = hostChildPids(profile).filter((pid) => !before.includes(pid));
    if (after.length > 0) {
      restartMs = Math.round(performance.now() - restartStarted);
      break;
    }
    await sleep(500);
  }
  let error = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await sleep(attempt === 0 ? 6_000 : 10_000);
      await submitTurn(page, "PERF after host restart", { selectModel: false });
      await waitForText(page, "PERF answer completed.", 90_000);
      error = null;
      break;
    } catch (caught) {
      error = String(caught).split("\n")[0];
      await page.screenshot({ path: path.resolve(path.dirname(outputPath), `b19-attempt-${attempt}.png`) }).catch(() => undefined);
      await page.keyboard.press("Escape").catch(() => undefined);
    }
  }
  const measured = await sampler.stop();
  await shutdown(handle);
  await stub.close();
  return {
    id: name,
    ok: error === null && restartMs !== null,
    error: error ?? (restartMs === null ? "the Host NodeService generation did not respawn within 40 s" : null),
    killedHostPids: before,
    restartMs,
    providerRequests: stub.requests,
    ...measured,
  };
}

async function scenarioDirectorWatching(name) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspace = path.join(profile, "Perf Director");
  fs.mkdirSync(path.join(workspace, ".saipen"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# perf director fixture\n");
  fs.writeFileSync(path.join(workspace, ".saipen", "STATE.md"), [
    "---",
    "phase: DONE",
    "task: none",
    "next_action: PHASE SCOUT T-1",
    "blocker: none",
    "agent: perf",
    "updated: \"2026-12-05T00:00:00Z\"",
    "---",
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(workspace, ".saipen", "BOARD.md"), "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n");
  fs.writeFileSync(path.join(workspace, ".saipen", "LOG.md"), "");
  prepareProfile(profile, [workspace]);
  const stub = await startStub({ delayFirstMs: 1_000 }).start();
  bindStubUrl(profile, stub.baseUrl);
  const handle = await launch(profile, [workspace]);
  const page = handle.page;
  let error = null;
  let started = false;
  try {
    // The Director panel resolves configured projects from the workspace list.
    await openZaicodeDirector(page);
    const panel = page.locator('[data-testid="ai-director-panel"]').first();
    await panel.waitFor({ timeout: 20_000 });
    const projectLabel = panel.locator("label", { hasText: "Perf Director" }).first();
    const projectBox = projectLabel.locator('input[type="checkbox"]');
    if (!(await projectBox.isChecked())) await projectBox.check();
    const select = panel.getByTestId("ai-director-model");
    const options = await select.locator("option").allTextContents();
    const wanted = options.find((option) => /SAIFREN|deepseek/i.test(option));
    if (wanted) await select.selectOption({ label: wanted });
    const startButton = panel.getByTestId("ai-director-start");
    if (await startButton.count()) {
      await startButton.click({ timeout: 20_000 });
      started = true;
    }
    // A started campaign persists under .zaicode/v2/zaicode-audit-autopilots.
    const campaignsDir = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots");
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const files = fs.existsSync(campaignsDir) ? fs.readdirSync(campaignsDir) : [];
      const enabled = files.some((file) => {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(campaignsDir, file), "utf8"));
          return parsed?.directorConfig?.enabled === true;
        } catch {
          return false;
        }
      });
      if (enabled) break;
      await sleep(500);
    }
    started = started && fs.existsSync(campaignsDir);
  } catch (caught) {
    error = String(caught).split("\n")[0];
  }
  // Settle the initial supervisory/audit work first; WATCHING is the quiet
  // window that follows it.
  await sleep(25_000);
  const callsBeforeWatching = stub.requests;
  const sampler = new Sampler(handle.app).start();
  await sleep(20_000);
  const measured = await sampler.stop();
  const modelCalls = stub.requests - callsBeforeWatching;
  await shutdown(handle);
  await stub.close();
  return {
    id: name,
    ok: error === null && started && modelCalls === 0,
    error: error ?? (started ? (modelCalls === 0 ? null : `${modelCalls} model calls while WATCHING`) : "Director campaign did not start"),
    directorStarted: started,
    providerRequests: modelCalls,
    ...measured,
  };
}

async function scenarioCompaction(name) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-perf-"));
  const workspace = path.join(profile, "Perf Compact");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# perf compact fixture\n");
  prepareProfile(profile, [workspace], 2_000);
  const stub = await startStub().start();
  bindStubUrl(profile, stub.baseUrl);
  const handle = await launch(profile, [workspace]);
  const page = handle.page;
  const padding = "PERF padding ".repeat(700);
  let error = null;
  let compactionSeen = false;
  const sampler = new Sampler(handle.app).start();
  try {
    for (let index = 0; index < 4; index += 1) {
      await submitTurn(page, `${padding} turn ${index}`);
      await page.getByText("PERF answer completed.", { exact: true }).nth(index).waitFor({ timeout: 60_000 });
      if (await page.getByText(/compact/i).count()) compactionSeen = true;
    }
  } catch (caught) {
    error = String(caught).split("\n")[0];
  }
  const measured = await sampler.stop();
  await shutdown(handle);
  await stub.close();
  return { id: name, ok: error === null, error, compactionSeen, providerRequests: stub.requests, ...measured };
}

const SCENARIOS = {
  B01: () => scenarioStartup("B01 cold startup"),
  B02: async (profile) => scenarioStartup("B02 warm startup", profile),
  B03: () => scenarioIdle("B03 open, no project", { projects: 0 }),
  B04: () => scenarioIdle("B04 one idle project", { projects: 1 }),
  B05: () => scenarioTurn("B05 one active executor", { slowTool: true, timeout: 90_000 }),
  B06: () => scenarioTurn("B06 provider response wait", { delayFirstMs: 6_000, timeout: 90_000 }),
  B07: () => scenarioDirectorWatching("B07 Director watching"),
  B08: () => scenarioMulti("B08 four active projects", { projects: 4, workload: "slow" }),
  B09: () => scenarioMulti("B09 compile while others wait", { projects: 4, workload: "compile" }),
  B10: () => scenarioMonitor("B10 monitor open", true),
  B11: () => scenarioMonitor("B11 monitor closed", false),
  B12: () => scenarioIdle("B12 sidebar metrics", { projects: 1, sidebar: "detailed" }),
  B13: () => scenarioIdle("B13 SAIHOME hidden", { projects: 1, hidden: true }),
  B14: () => scenarioIdle("B14 minimized", { projects: 1, minimized: true }),
  B15: () => scenarioLongConversation("B15 long conversation"),
  B16: () => scenarioCompaction("B16 context refresh and compaction"),
  B17: () => scenarioSwitching("B17 repeated project switching"),
  B18: () => scenarioTurn("B18 provider timeout and recovery", { failFirst: 2, timeout: 90_000 }),
  B19: () => scenarioHostRestart("B19 host restart"),
  B20: () => scenarioIdle("B20 bounded soak", { projects: 1, soak: true }),
};

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// ── driver ─────────────────────────────────────────────────────────────────
async function main() {
  const results = [];
  const startedAt = new Date().toISOString();
  let warmProfile;
  try {
    for (const [id, run] of Object.entries(SCENARIOS)) {
      if (only && !only.has(id)) continue;
      const scenarioStarted = performance.now();
      const limitMs = id === "B20" ? soakMs + 120_000 : 240_000;
      let record;
      try {
        record = await withTimeout(run(warmProfile), limitMs, id);
        if (id === "B01") warmProfile = record.profile;
        if (id === "B02" && record.profile) delete record.profile;
      } catch (error) {
        record = { id, ok: false, error: String(error?.stack ?? error).split("\n").slice(0, 3).join(" | ") };
      }
      record.elapsedMs = Math.round(performance.now() - scenarioStarted);
      results.push(record);
      process.stderr.write(`[perf-matrix] ${id} ${record.ok ? "ok" : "FAILED"} ${record.error ?? ""}\n`);
    }
  } finally {
    for (const handle of Array.from(activeHandles)) await shutdown(handle);
  }
  const skipped = [].filter((id) => !only || only.has(id));
  for (const id of skipped) {
    results.push({
      id,
      ok: false,
      skipped: true,
      reason: "not applicable",
    });
  }
  const receipt = {
    schema: 1,
    kind: "zaicode-perf-matrix",
    executablePath,
    executableSha256: await sha256File(executablePath),
    node: process.version,
    platform: `${os.type()} ${os.release()}`,
    cpus: os.cpus().length,
    totalRamBytes: os.totalmem(),
    startedAt,
    finishedAt: new Date().toISOString(),
    only: only ? [...only] : null,
    results,
  };
  fs.writeFileSync(outputPath, JSON.stringify(receipt, null, 2));
  process.stdout.write(JSON.stringify({ ok: results.every((result) => result.ok || result.skipped), outputPath, results }, null, 2) + "\n");
  if (strict && results.some((result) => !result.ok && !result.skipped)) process.exitCode = 1;
}

function sha256File(file) {
  const { createHash } = require("node:crypto");
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
