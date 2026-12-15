// T-856/T-860 packaged acceptance: Problip plays one cue chain, never two at once.
//
//   node packages/desktop/scripts/verify-t856-problip.cjs [ZAICODE.exe] [--out DIR] [--receipt FILE] [--keep]
//
// Throw-away profile. Every cue the renderer starts (HTMLMediaElement.play on a Problip sound) is
// reported over the console with its time. With FIXED_5S two cues closer than 4 s mean two chains.
// Run 1 turns "run on launch" on; run 2 (a new launch) must start Problip by itself and keep one
// chain across a renderer reload in the same launch; after the operator stops it, a reload in the same
// launch keeps it stopped (T-860: the reload takes the app's switch, not "run on launch").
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
const receiptPath = option("--receipt") ?? path.join(outDir, "t856-problip-receipt.json");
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

function profileEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t856 ${path.basename(profile)}`,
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
  return { app, page, pid };
}


const PLAY_TAG = "[T856-PLAY]";
const AUDIO_KEY = "zaicode-audio-v1";
const MIN_GAP_MS = 4_000;

function trackPlays(page, plays) {
  page.on("console", (message) => {
    const text = message.text();
    if (!text.startsWith(PLAY_TAG)) return;
    const [at, src] = text.slice(PLAY_TAG.length).trim().split(" ");
    plays.push({ at: Number(at), src: src ?? "" });
  });
}

async function instrument(page) {
  const script = `(() => {
    if (window.__t856) return; window.__t856 = true;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      try { console.log("${PLAY_TAG} " + Date.now() + " " + String(this.currentSrc || this.src || "").slice(-60)); } catch {}
      return play.apply(this, arguments);
    };
  })();`;
  await page.addInitScript(script);
  await page.evaluate(script);
}

function problipPlays(plays, fromMs, toMs) {
  return plays.filter((play) => play.at >= fromMs && play.at <= toMs && !/ambience|ambient/i.test(play.src));
}

function gaps(plays) {
  const sorted = plays.map((play) => play.at).sort((a, b) => a - b);
  return sorted.slice(1).map((at, index) => at - sorted[index]);
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-t856-"));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const receipt = {
    ok: false,
    ticket: "T-856",
    generatedAt: new Date().toISOString(),
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    profile,
    checks: {},
    errors: [],
  };
  let app;
  let page;
  let pid;
  try {
    // Run 1: turn "run on launch" on with a fixed 5 s cadence, then quit.
    ({ app, page, pid } = await openApp(profile, workspace));
    await page.evaluate((key) => {
      localStorage.setItem(
        key,
        JSON.stringify({ problip: { runOnLaunch: true, running: false, interval: "FIXED_5S", volume: 1, skipWhileBusy: false } }),
      );
    }, AUDIO_KEY);
    await Promise.race([app.close().catch(() => undefined), sleep(10_000)]);
    killTree(pid);
    app = undefined;
    await sleep(2_000);

    // Run 2: a new launch starts Problip by itself.
    ({ app, page, pid } = await openApp(profile, workspace));
    const plays = [];
    trackPlays(page, plays);
    await instrument(page);
    const launchFrom = Date.now();
    await sleep(31_000);
    const launchPlays = problipPlays(plays, launchFrom, Date.now());
    receipt.checks.launch = { cues: launchPlays.length, gapsMs: gaps(launchPlays), sources: [...new Set(launchPlays.map((p) => p.src))] };
    assert.ok(launchPlays.length >= 4, `run on launch starts Problip (${launchPlays.length} cues in 31 s)`);
    assert.ok(gaps(launchPlays).every((gap) => gap >= MIN_GAP_MS), `one chain after launch: gaps ${gaps(launchPlays).join(",")}`);

    // Renderer reload in the same launch: still exactly one chain, and it keeps running.
    const reloadAt = Date.now();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.innerText.trim().length > 100, null, { timeout: 120_000 });
    await sleep(31_000);
    const reloadPlays = problipPlays(plays, reloadAt, Date.now());
    const acrossPlays = problipPlays(plays, launchFrom, Date.now());
    receipt.checks.reload = { cues: reloadPlays.length, gapsMs: gaps(reloadPlays) };
    receipt.checks.acrossReloadMinGapMs = Math.min(...gaps(acrossPlays));
    assert.ok(reloadPlays.length >= 4, `Problip keeps running after a reload (${reloadPlays.length} cues in 31 s)`);
    assert.ok(gaps(acrossPlays).every((gap) => gap >= MIN_GAP_MS), `one chain across the reload: gaps ${gaps(acrossPlays).join(",")}`);

    // T-860: the operator stops Problip; a reload in the same launch must keep it stopped even though
    // "run on launch" is on (the old per-window rule started it again).
    // The stop arrives the way a stop from another app window does: the shared switch key changes and
    // the storage event reaches this window (T-856). The footer layout decides where the Problip button
    // sits, so the driver does not depend on it.
    await page.evaluate(() => {
      const value = JSON.stringify({ running: false, at: Date.now() });
      localStorage.setItem("zaicode-problip-switch", value);
      window.dispatchEvent(
        new StorageEvent("storage", { key: "zaicode-problip-switch", newValue: value, storageArea: localStorage }),
      );
    });
    const stoppedAt = Date.now();
    await sleep(8_000);
    const beforeReload = problipPlays(plays, stoppedAt + 500, Date.now());
    receipt.checks.afterStop = { cues: beforeReload.length };
    assert.equal(beforeReload.length, 0, `the stop takes effect (${beforeReload.length} cues)`);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.innerText.trim().length > 100, null, { timeout: 120_000 });
    await sleep(15_000);
    const afterStop = problipPlays(plays, stoppedAt + 500, Date.now());
    receipt.checks.afterStopReload = { cues: afterStop.length };
    assert.equal(afterStop.length, 0, `a stop survives a reload in the same launch (${afterStop.length} cues)`);
    receipt.ok = true;
  } catch (error) {
    receipt.errors.push(String(error?.stack ?? error).slice(0, 2_000));
    throw error;
  } finally {
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    if (app) await Promise.race([app.close().catch(() => undefined), sleep(10_000)]);
    killTree(pid);
    if (!keepProfile) {
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } catch (error) {
        receipt.checks.profileCleanupError = String(error?.message ?? error);
      }
    }
    console.log(`T-856 receipt: ${receiptPath}`);
  }
}

main().then(
  () => console.log("PASS T-856 packaged Problip: one cue chain at launch and across a reload; a stop survives a reload"),
  (error) => {
    console.error(`FAIL T-856 packaged Problip: ${error?.message ?? error}`);
    process.exitCode = 1;
  },
);
