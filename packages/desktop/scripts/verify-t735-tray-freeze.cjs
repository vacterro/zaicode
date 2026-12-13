// T-735 packaged acceptance: a window hidden to the tray returns with a
// renderer whose event loop is stuck. Revealing it (the tray/dock path is
// `ensurePrimaryWindow`) must run a bounded actual health check, reload only
// the renderer, keep the window, and leave the session Host process alive.
//
//   node packages/desktop/scripts/verify-t735-tray-freeze.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--keep]
//
// The freeze is a real renderer busy loop, not a stubbed event: the probe's
// executeJavaScript("1") can never answer, so only the timeout + reload can
// bring the window back. Everything runs on a throw-away profile; the
// operator's own app, profile and database are untouched.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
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
const outDir = option("--out") ?? path.dirname(path.dirname(executablePath));
const receiptPath = option("--receipt") ?? path.join(outDir, "t735-tray-freeze-receipt.json");
const keepProfile = process.argv.includes("--keep");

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

function powershell(script) {
  return execFileSync(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-Command", script],
    { windowsHide: true, encoding: "utf8", timeout: 30_000 },
  );
}

function processSnapshot(mainPid) {
  const host = powershell(
    `Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${mainPid} -and $_.CommandLine -match 'node.mojom.NodeService' } | ForEach-Object { $_.ProcessId }`,
  )
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);
  return { hostPids: host };
}

function profileEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t735 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_SESSIONS_STORAGE_DIR: path.join(profile, "sessions"),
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

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-t735-"));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const receipt = {
    ok: false,
    ticket: "T-735",
    generatedAt: new Date().toISOString(),
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    profile,
    checks: {},
    errors: [],
  };

  let app;
  let mainPid;
  try {
    app = await _electron.launch({
      executablePath,
      args: [`--user-data-dir=${profile}`, "--open-workspace", workspace, ...QUIET_LAUNCH_ARGS],
      env: profileEnv(profile),
      cwd: profile,
      timeout: 120_000,
    });
    installQuietWindows(app);
    mainPid = app.process().pid;
    receipt.mainPid = mainPid;

    let page;
    const deadline = Date.now() + 120_000;
    while (!page && Date.now() < deadline) {
      page = app.windows().find((candidate) => candidate.url().includes("/out/renderer/index.html"));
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
    await sleep(3_000);

    // Force the Host to exist: a fresh draft opens the Agent Host the reload
    // must preserve. Candidates mirror the other packaged harnesses.
    for (const selector of [
      '[data-testid="v4-new-session"]',
      '[data-testid="v4-session-new"]',
      '[data-testid="v4-new-task"]',
      'button:has-text("New session")',
      'button:has-text("New task")',
    ]) {
      const target = page.locator(selector).first();
      if ((await target.count()) === 0) continue;
      await target.click({ timeout: 5_000 }).catch(() => undefined);
      await sleep(2_500);
      if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) break;
    }

    let before = processSnapshot(mainPid);
    const hostDeadline = Date.now() + 30_000;
    while (before.hostPids.length === 0 && Date.now() < hostDeadline) {
      await sleep(1_000);
      before = processSnapshot(mainPid);
    }
    const utilityMetrics = await app.evaluate(({ app }) =>
      app
        .getAppMetrics()
        .filter((metric) => metric.type === "Utility")
        .map((metric) => ({
          pid: metric.pid,
          name: metric.name ?? "",
          serviceName: metric.serviceName ?? "",
        })),
    );
    receipt.checks.utilityMetricsBefore = utilityMetrics;
    receipt.checks.hostPidsBefore = before.hostPids;
    assert.ok(
      before.hostPids.length > 0 || utilityMetrics.length > 0,
      "a Utility/Host process exists before the freeze",
    );

    await app.evaluate(({ app, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((candidate) =>
        candidate.webContents.getURL().includes("/out/renderer/index.html"),
      );
      if (!win) throw new Error("main window not found in main process");
      globalThis.__t735 = {
        unresponsiveAt: 0,
        loadedAfterReveal: 0,
        windowId: win.id,
        activate: 0,
        startLoading: 0,
        renderGone: null,
      };
      app.on("activate", () => {
        globalThis.__t735.activate += 1;
      });
      win.webContents.on("unresponsive", () => {
        if (!globalThis.__t735.unresponsiveAt) globalThis.__t735.unresponsiveAt = Date.now();
      });
      win.webContents.on("did-start-loading", () => {
        globalThis.__t735.startLoading += 1;
      });
      win.webContents.on("render-process-gone", (_event, details) => {
        globalThis.__t735.renderGone = details?.reason ?? "unknown";
      });
      win.webContents.on("did-finish-load", () => {
        globalThis.__t735.loadedAfterReveal += 1;
      });
      win.hide();
      // A real stuck event loop. Do not await: it never settles while frozen.
      void win.webContents.executeJavaScript("while (true) {}").catch(() => undefined);
    });

    // Reveal immediately, before Chromium's hang monitor has emitted
    // `unresponsive`: this exercises the bounded active probe, not the 15 s timer.
    const revealAt = Date.now();
    await app.evaluate(({ app }) => {
      app.emit("activate");
    });

    let reloadedAt = 0;
    let last;
    const reloadDeadline = Date.now() + 25_000;
    while (Date.now() < reloadDeadline) {
      last = await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((candidate) =>
          candidate.webContents.getURL().includes("/out/renderer/index.html"),
        );
        return {
          exists: Boolean(win) && !win.isDestroyed(),
          visible: Boolean(win) && !win.isDestroyed() && win.isVisible(),
          loaded: globalThis.__t735.loadedAfterReveal,
          waiting: Boolean(win) && !win.isDestroyed() && win.webContents.isWaitingForResponse(),
          url: win && !win.isDestroyed() ? win.webContents.getURL() : "",
        };
      });
      if (last.loaded >= 1 && !last.waiting) {
        reloadedAt = Date.now();
        break;
      }
      await sleep(300);
    }

    receipt.checks.revealAt = revealAt;
    receipt.checks.reloadedAt = reloadedAt || null;
    receipt.checks.reloadDelayMs = reloadedAt ? reloadedAt - revealAt : null;
    const trace = await app.evaluate(() => globalThis.__t735);
    receipt.checks.unresponsiveAt = trace.unresponsiveAt || null;
    receipt.checks.activateEvents = trace.activate;
    receipt.checks.didStartLoading = trace.startLoading;
    receipt.checks.renderGone = trace.renderGone;
    receipt.checks.windowVisibleAfterReveal = last?.visible ?? false;
    receipt.checks.urlAfterReload = last?.url ?? "";
    if (!reloadedAt) {
      const logDir = path.join(profile, ".zaicode", "v2", "logs");
      try {
        const file = fs
          .readdirSync(logDir)
          .filter((name) => name.endsWith(".log"))
          .sort()
          .at(-1);
        if (file) {
          const lines = fs.readFileSync(path.join(logDir, file), "utf8").split(/\r?\n/);
          receipt.checks.logTail = lines.filter((line) => line.trim()).slice(-40);
        }
      } catch (error) {
        receipt.checks.logTailError = String(error?.message ?? error);
      }
    }
    assert.ok(reloadedAt, "the frozen renderer is reloaded after the reveal");
    assert.ok(last.exists, "the window itself is kept (no destroy/rebuild)");
    assert.equal(last.visible, true, "the reveal shows the window");
    assert.ok(
      receipt.checks.reloadDelayMs < 10_000,
      `recovery used the bounded probe, not the 15 s timer (${receipt.checks.reloadDelayMs} ms)`,
    );

    // The reloaded renderer must actually answer again.
    const answer = await Promise.race([
      app.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((candidate) =>
          candidate.webContents.getURL().includes("/out/renderer/index.html"),
        );
        return win.webContents.executeJavaScript("1 + 1", true);
      }),
      sleep(8_000).then(() => "timeout"),
    ]);
    receipt.checks.rendererAnswerAfterReload = answer;
    assert.equal(answer, 2, "the reloaded renderer executes JavaScript again");

    const after = processSnapshot(mainPid);
    const utilityMetricsAfter = await app.evaluate(({ app }) =>
      app
        .getAppMetrics()
        .filter((metric) => metric.type === "Utility")
        .map((metric) => ({
          pid: metric.pid,
          name: metric.name ?? "",
          serviceName: metric.serviceName ?? "",
        })),
    );
    receipt.checks.hostPidsAfter = after.hostPids;
    receipt.checks.utilityMetricsAfter = utilityMetricsAfter;
    for (const pid of before.hostPids) {
      assert.ok(after.hostPids.includes(pid), `session Host pid ${pid} survived the renderer reload`);
    }
    // The durable services (Agent Host, cron scheduler) are what a renderer
    // reload must never restart. Transient Utility children are out of scope.
    for (const metric of utilityMetrics.filter(
      (candidate) => candidate.serviceName === "node.mojom.NodeService",
    )) {
      assert.ok(
        utilityMetricsAfter.some((candidate) => candidate.pid === metric.pid),
        `Utility pid ${metric.pid} (${metric.serviceName || metric.name}) survived the renderer reload`,
      );
    }

    receipt.ok = true;
  } catch (error) {
    receipt.errors.push(String(error?.stack ?? error).slice(0, 2_000));
    throw error;
  } finally {
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    if (app) {
      await Promise.race([app.close().catch(() => undefined), sleep(10_000)]);
    }
    killTree(mainPid);
    if (!keepProfile) {
      // Windows can hold the profile for a moment after the process tree dies;
      // a locked temp profile is not a product failure.
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } catch (error) {
        receipt.checks.profileCleanupError = String(error?.message ?? error);
      }
    }
    console.log(`T-735 receipt: ${receiptPath}`);
  }
}

main().then(
  () => console.log("PASS T-735 packaged tray-freeze recovery"),
  (error) => {
    console.error(`FAIL T-735 packaged tray-freeze recovery: ${error?.message ?? error}`);
    process.exitCode = 1;
  },
);
