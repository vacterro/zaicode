// Cold first start probe for the PACKAGED app.
//
//   node packages/desktop/scripts/verify-zaicode-cold-start.cjs <win-unpacked dir | ZAICODE.exe>
//        [--fresh-copy] [--runs N] [--out FILE] [--keep]
//
// A first launch after installation is the slowest one the operator ever sees:
// every file is new to the OS cache and to the antivirus, no V8 code cache
// exists, and the databases are created. The SAIPEN owner's laptop measured
// 69 s and a startup_status_timeout on such a launch, 24.4 s on a reinstall,
// 9.1 s on the second launch. This probe reproduces that sequence on any
// machine without installing anything:
//
//   --fresh-copy  copy the application folder to a new temp folder first, so
//                 its files are new (as after an install), and delete it after;
//   --runs N      launch N times on the same copy and profile (1 = first start
//                 only; 2 = first + second, the laptop's pair).
//
// Each run records the startup phases the host published (the loading screen
// carries them as data attributes) with the time since spawn, the host's own
// startup timing lines, and whether the workspace shell mounted. Windows stay
// quiet (QUIET_LAUNCH_ARGS): no focus is taken from the operator's desktop.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const flag = (name) => process.argv.includes(name);

const target = path.resolve(process.argv[2] ?? "");
const sourceDir = target.toLowerCase().endsWith(".exe") ? path.dirname(target) : target;
const runs = Math.max(1, Number(option("--runs") ?? 1));
const outFile = option("--out");
const readyTimeoutMs = Number(option("--ready-timeout-ms") ?? 300_000);

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } catch {
    // already gone
  }
}

function isolatedEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE cold ${path.basename(profile)}`,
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
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) delete env[key];
  }
  return env;
}

/** Host log lines that carry startup timings (written by hostDatabaseStartup). */
function readStartupLogLines(profile) {
  const lines = [];
  const visit = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) visit(full, depth + 1);
      else if (entry.isFile() && /\.log$/i.test(entry.name)) {
        try {
          for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
            if (/startup-timing|database startup failed|Storage preparation failed/.test(line)) lines.push(line.slice(0, 400));
          }
        } catch {
          // unreadable log
        }
      }
    }
  };
  visit(profile, 0);
  return lines;
}

async function launchOnce({ executablePath, profile, label }) {
  const spawnedAt = Date.now();
  const timeline = [];
  let app;
  let pid = 0;
  const result = { label, ok: false, readyMs: null, windowMs: null, failure: null, timeline };
  try {
    app = await _electron.launch({
      executablePath,
      args: [`--user-data-dir=${profile}`, ...QUIET_LAUNCH_ARGS],
      cwd: profile,
      env: isolatedEnv(profile),
      timeout: readyTimeoutMs,
    });
    installQuietWindows(app);
    pid = app.process().pid;
    let page;
    const deadline = spawnedAt + readyTimeoutMs;
    while (!page && Date.now() < deadline) {
      page = app.windows().find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
      if (!page) await sleep(100);
    }
    if (!page) throw new Error("no main window");
    result.windowMs = Date.now() - spawnedAt;
    let last = "";
    while (Date.now() < deadline) {
      const probe = await page
        .evaluate(() => {
          const node = document.querySelector("[data-testid^='database-startup']");
          const body = document.body?.innerText?.trim() ?? "";
          return {
            phase: node?.getAttribute("data-phase") ?? null,
            databasePhase: node?.getAttribute("data-database-phase") ?? null,
            errorCode: node?.getAttribute("data-error-code") ?? null,
            slow: node?.getAttribute("data-slow") === "true",
            ready: !node && body.length > 100,
          };
        })
        .catch(() => null);
      if (probe) {
        const key = `${probe.phase}/${probe.databasePhase}/${probe.errorCode}/${probe.slow}/${probe.ready}`;
        if (key !== last) {
          timeline.push({ ms: Date.now() - spawnedAt, ...probe });
          last = key;
        }
        if (probe.ready) {
          result.ok = true;
          result.readyMs = Date.now() - spawnedAt;
          break;
        }
        if (probe.slow) result.sawSlow = true;
        if (probe.phase === "failed") {
          result.failure = probe.errorCode ?? "failed";
          // keep watching: a retry may still bring it up without a reopen
        }
      }
      await sleep(100);
    }
    if (!result.ok && !result.failure) result.failure = "ready-timeout";
  } catch (error) {
    result.failure = String(error?.message ?? error).slice(0, 300);
  } finally {
    try {
      await Promise.race([app?.close(), sleep(10_000)]);
    } catch {
      // closing failed: kill below
    }
    killTree(pid);
  }
  result.hostTimings = readStartupLogLines(profile);
  return result;
}

async function main() {
  if (!fs.existsSync(path.join(sourceDir, "ZAICODE.exe"))) throw new Error(`no ZAICODE.exe in ${sourceDir}`);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-cold-"));
  const appDir = flag("--fresh-copy") ? path.join(scratch, "app") : sourceDir;
  const profile = path.join(scratch, "profile");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  const report = { executable: path.join(appDir, "ZAICODE.exe"), freshCopy: flag("--fresh-copy"), startedAt: new Date().toISOString(), runs: [] };
  try {
    if (flag("--fresh-copy")) {
      const copyStarted = Date.now();
      fs.cpSync(sourceDir, appDir, { recursive: true });
      report.copyMs = Date.now() - copyStarted;
    }
    for (let index = 0; index < runs; index += 1) {
      const run = await launchOnce({ executablePath: path.join(appDir, "ZAICODE.exe"), profile, label: index === 0 ? "first" : `repeat-${index}` });
      report.runs.push(run);
      console.log(
        `[cold-start] ${run.label}: ${run.ok ? `ready ${run.readyMs} ms` : `NOT READY (${run.failure})`}; window ${run.windowMs ?? "-"} ms; ` +
          run.timeline.map((entry) => `${entry.ms}:${entry.phase}/${entry.databasePhase ?? "-"}${entry.slow ? "~slow" : ""}${entry.errorCode ? `!${entry.errorCode}` : ""}`).join(" "),
      );
      for (const line of run.hostTimings) console.log(`[cold-start]   ${line}`);
    }
  } finally {
    report.finishedAt = new Date().toISOString();
    if (outFile) fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
    if (!flag("--keep")) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  process.exit(report.runs.every((run) => run.ok) ? 0 : 1);
}

main().catch((error) => {
  console.error(`[cold-start] ${error?.stack ?? error}`);
  process.exit(2);
});
