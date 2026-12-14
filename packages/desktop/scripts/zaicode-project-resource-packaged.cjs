const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, join, resolve } = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");
const { readZaicodeInEnglish, zaicodeSidebarEntry } = require("./zaicode-surface.cjs");

async function openResourceManager(app, page) {
  await page.evaluate(() => window.zcode.executeDesktopCommand("openResourceManager"));
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const resourcePage = app.windows().find((window) => window.url().includes("resource-manager.html"));
    if (resourcePage) {
      await resourcePage.getByTestId("resource-manager").waitFor();
      return resourcePage;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Resource Manager window did not open");
}

async function benchmark(app, page) {
  const periods = [];
  for (const visible of [false, true, false]) {
    const resourcePage = visible ? await openResourceManager(app, page) : null;
    const times = [];
    const snapshots = new Set();
    const samples = [];
    const started = performance.now();
    for (let index = 0; index < 15; index++) {
      const delay = started + index * 1000 - performance.now();
      if (delay > 0) await new Promise((resolveWait) => setTimeout(resolveWait, delay));
      const measurement = await app.evaluate(({ app: electron }) => {
        const metrics = electron.getAppMetrics();
        return {
          cpuPercent: metrics.reduce((sum, item) => sum + item.cpu.percentCPUUsage, 0),
          workingSetBytes: metrics.reduce((sum, item) => sum + item.memory.workingSetSize * 1024, 0),
          processCount: metrics.length,
        };
      });
      samples.push(measurement);
      if (resourcePage) {
        const at = performance.now();
        const snapshotTime = await resourcePage.evaluate(async () => (await window.resourceManager.getSnapshot()).sampledAt);
        times.push(Math.round(performance.now() - at));
        snapshots.add(snapshotTime);
      }
    }
    periods.push({
      visible,
      elapsedMs: Math.round(performance.now() - started),
      observedSnapshotCount: snapshots.size,
      requestDurationMs: times,
      electronSamples: samples,
    });
    await resourcePage?.close();
  }
  return periods;
}

async function assertUnregisteredWindowDenied(app) {
  const marker = "data:text/html,resource-authorization-fixture";
  await app.evaluate(async ({ app: electron, BrowserWindow }, url) => {
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: `${electron.getAppPath()}/out/preload/resourceManager.cjs`,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await window.loadURL(url);
  }, marker);
  const probe = app.windows().find((window) => window.url() === marker);
  assert(probe, "unregistered renderer fixture did not open");
  try {
    const refusal = await probe.evaluate(async () => {
      if (!window.resourceManager) return "preload unavailable";
      window.resourceManager.setSamplingActive(true);
      try {
        await window.resourceManager.getSnapshot();
        return "unexpectedly authorized";
      } catch (error) {
        return String(error);
      }
    });
    assert.match(refusal, /Resource sampling is inactive/);
  } finally {
    await probe.close();
  }
}

async function openMainWindow(app) {
  const quiet = installQuietWindows(app);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const page = app.windows().find((window) => window.url().includes("/out/renderer/index.html"));
    if (page) {
      await page.locator('[data-workspace-shell="true"]').waitFor({ timeout: 45_000 });
      await page.setViewportSize({ width: 1280, height: 900 });
      await quiet();
      return page;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  throw new Error("main renderer did not open");
}

async function main() {
  const executablePath = resolve(process.argv[2]);
  const profile = mkdtempSync(join(tmpdir(), "zaicode-resources-"));
  const roaming = join(profile, "AppData", "Roaming");
  const local = join(profile, "AppData", "Local");
  const workspace = join(profile, "Resource Monitor Fixture");
  mkdirSync(roaming, { recursive: true });
  mkdirSync(local, { recursive: true });
  mkdirSync(workspace);
  writeFileSync(join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE resources ${basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    ZCODE_ZAICODE_MODE: "1",
    ZAICODE_CUSTOMIZATION_DIR: join(profile, "customization"),
    ZAICODE_UPDATES: "off",
    ZCODE_DESKTOP_SKIP_MACHINE_STATE: "1",
  };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) delete env[key];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  const launch = () => _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, `--open-workspace=${workspace}`, ...QUIET_LAUNCH_ARGS],
    cwd: profile,
    env,
    timeout: 60_000,
  });
  const launchedAt = performance.now();
  const app = await launch();
  let closed = false;
  try {
    const page = await openMainWindow(app);
    if (process.argv[3] === "--startup") {
      const newProfileMs = Math.round(performance.now() - launchedAt);
      await app.close();
      closed = true;
      const relaunchedAt = performance.now();
      const warmApp = await launch();
      try {
        await openMainWindow(warmApp);
        console.log(JSON.stringify({
          executablePath, newProfileMs, reusedProfileMs: Math.round(performance.now() - relaunchedAt),
        }));
      } finally {
        await warmApp.close();
      }
      return;
    }
    if (process.argv[3] === "--benchmark") {
      console.log(JSON.stringify({ executablePath, profile, periods: await benchmark(app, page) }));
      return;
    }
    await readZaicodeInEnglish(page);
    if (process.argv.includes("--sidebar")) {
      await page.evaluate(() => {
        const key = "zaicode-sidebar-prefs-v1";
        const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
        localStorage.setItem(key, JSON.stringify({ ...stored, resourceIndicators: "detailed" }));
      });
      await page.reload();
      await page.locator('[data-zaicode-project-resources="detailed"]').first().waitFor();
    }
    await (await zaicodeSidebarEntry(page, "zaicode-sidebar-saihome")).click({ timeout: 15_000 });
    const card = page.locator('[data-zaicode-saihome] [data-zaicode-home-widget="load"]');
    await card.waitFor({ timeout: 15_000 });
    assert(!app.windows().some((window) => window.url().includes("resource-manager.html")));
    // SRC-540 §6: the project row still selects its project while the live
    // indicators are on; leaving SAIHOME is the observable navigation.
    const projectRow = page.locator('[data-testid^="workspace-item-"]')
      .filter({ hasText: "Resource Monitor Fixture" }).first();
    await projectRow.waitFor({ timeout: 15_000 });
    await projectRow.click();
    await page.locator("[data-zaicode-saihome]").waitFor({ state: "hidden", timeout: 15_000 });
    await (await zaicodeSidebarEntry(page, "zaicode-sidebar-saihome")).click({ timeout: 15_000 });
    await card.waitFor({ timeout: 15_000 });
    const result = await page.evaluate(async () => {
      try {
        const [first, second] = await Promise.all([
          window.zcode.getResourceUsageSnapshot(),
          window.zcode.getResourceUsageSnapshot(),
        ]);
        return {
          sampledAt: first.sampledAt,
          secondSampledAt: second.sampledAt,
          workingSetBytes: first.app.memoryBytes,
          machineRamBytes: first.system.memoryTotalBytes,
          processes: first.processes.length,
        };
      } catch (error) {
        return { error: String(error) };
      }
    });
    console.log(JSON.stringify({ executablePath, profile, ...result }));
    assert(!result.error, result.error);
    assert(result.workingSetBytes > 0 && result.machineRamBytes > 0 && result.processes > 0);
    assert.equal(result.sampledAt, result.secondSampledAt);
    await assertUnregisteredWindowDenied(app);
    await card.getByText(/App shell and hosts|Machine CPU/).first().waitFor({ timeout: 15_000 });
    await card.getByTestId("project-load-row").filter({ hasText: "Resource Monitor Fixture" }).waitFor();
    if (process.argv.includes("--sidebar")) {
      const fixture = card.getByTestId("project-load-row").filter({ hasText: "Resource Monitor Fixture" });
      await fixture.locator("summary").evaluate((summary) => summary.click());
      await fixture.getByText("CPU average", { exact: false }).waitFor();
    }
    const screenshot = process.argv[3];
    if (screenshot && !screenshot.startsWith("--")) {
      await card.screenshot({ path: resolve(screenshot) });
      await page.screenshot({ path: resolve(screenshot.replace(/\.png$/, "-window.png")) });
    }
    const resourcePage = await openResourceManager(app, page);
    const [mainSample, resourceSample] = await Promise.all([
      page.evaluate(() => window.zcode.getResourceUsageSnapshot()),
      resourcePage.evaluate(() => window.resourceManager.getSnapshot()),
    ]);
    assert.equal(mainSample.sampledAt, resourceSample.sampledAt);
    await resourcePage.close();
    assert.equal((await page.evaluate(() => window.zcode.getResourceUsageSnapshot())).sampledAt, mainSample.sampledAt);
    await app.evaluate(({ BrowserWindow }, minimize) => {
      const main = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes("/out/renderer/index.html"));
      if (minimize) main?.minimize();
      else main?.hide();
    }, process.argv.includes("--minimize"));
    await page.waitForFunction(async () => {
      try {
        await window.zcode.getResourceUsageSnapshot();
        return false;
      } catch {
        return true;
      }
    });
  } finally {
    if (!closed) await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
