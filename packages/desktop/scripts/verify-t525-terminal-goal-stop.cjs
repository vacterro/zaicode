// Packaged ZAICODE T-524 terminal-goal stop gate (SRC-375/T-525, Lane B).
//
//   node packages/desktop/scripts/verify-t525-terminal-goal-stop.cjs [ZAICODE.exe] [--out DIR] [--receipt FILE]
//
// T-524's invariant is "a verified completed goal cannot automatically execute
// again". Two facts about the SHIPPED artifact are provable without a paid
// provider or a fabricated goal-verification verdict, and this gate proves them:
//
//   * the packaged renderer really carries the terminal gate (the shipped
//     app.asar contains the armed-over-terminal discriminator and the settlement
//     of a tail whose goal turned terminal -- not just the source checkout);
//   * the settlement CHANNEL the fix uses exists and works in the shipped main
//     process: an automatic retry episode is scheduled durably through the real
//     preload bridge, and the same attempt-scoped episode can then be cancelled
//     as terminal, with the durable file agreeing.
//
// What this gate does NOT claim: the end-to-end "goal verify pass -> no further
// automatic /goal send" leg needs a real goal verification verdict, i.e. an
// authorized provider credential or a deterministic SAIPEN goal-verify fixture.
// That leg is recorded as NOT_EXECUTED, never as a PASS. Lane C (real OS focus /
// throttling) needs a separate authorized desktop and is also NOT_EXECUTED.
//
// Never touches the operator's profile or installed runtime: own throw-away
// profile, own data dir, own app copy under packages/desktop/dist-accept-t525,
// and it kills only the process tree it started (by PID).
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const positional = process.argv
  .slice(2)
  .filter((arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"));
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-accept-t525/win-unpacked/ZAICODE.exe"),
);
const outDir = option("--out") ?? path.join(path.dirname(executablePath), "t525-terminal-goal");
const receiptPath = option("--receipt") ?? path.join(outDir, "t525-terminal-goal-stop.json");

const PROJECT_KEY = "proj_accept_t525";
const SESSION_ID = "sess_terminal_t525";
const EPISODE_COMMAND = "t525-episode-1";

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

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function buildIdentity() {
  const root = path.dirname(executablePath);
  const metaPath = path.join(root, "resources", "build-meta.json");
  const metadata = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;
  return {
    executable: executablePath,
    executableMtime: fs.statSync(executablePath).mtime.toISOString(),
    executableSha256: sha256(executablePath),
    asarSha256: sha256(path.join(root, "resources", "app.asar")),
    metadata,
  };
}

/** Same throw-away profile discipline as the other packaged gates. */
function launchEnvironment(profile, customizationDir) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t525 ${path.basename(profile)}`,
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
    ZAICODE_CUSTOMIZATION_DIR: customizationDir,
    ZAICODE_UPDATES: "off",
    ZCODE_DESKTOP_SKIP_MACHINE_STATE: "1",
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

function makeProfile() {
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t525-"));
  // No paid vendor window may be opened on a throw-away profile.
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  return profile;
}

/** Does the SHIPPED renderer bundle carry the T-524 terminal gate? */
function inspectShippedFix() {
  const asar = path.join(path.dirname(executablePath), "resources", "app.asar");
  const bytes = fs.readFileSync(asar);
  const text = bytes.toString("latin1");
  // Behaviour markers, not module names: the renderer bundle is minified, so only
  // the durable field and the two settlement reason strings survive verbatim.
  const markers = [
    "armedOverTerminalGoal",
    "the goal is complete: this tail belongs to the settled goal",
    "Auto Goal tail settled on a terminal goal",
    "auto-retry settled on a terminal goal",
  ];
  return {
    asar,
    size: bytes.length,
    markers: Object.fromEntries(markers.map((marker) => [marker, text.includes(marker)])),
  };
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  fs.mkdirSync(outDir, { recursive: true });
  const identity = buildIdentity();
  const evidence = {
    schema: "zaicode-t525-terminal-goal-stop/1",
    identity,
    startedAt: new Date().toISOString(),
    steps: [],
    lanes: {
      laneB: "IN_PROGRESS",
      laneC: "NOT_EXECUTED",
      endToEndGoalVerify: "NOT_EXECUTED",
    },
  };
  const record = (name, observation) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...observation });
  };

  // 1. The shipped artifact carries the fix (not merely the source checkout).
  const shipped = inspectShippedFix();
  record("shipped-fix", shipped);
  for (const [marker, present] of Object.entries(shipped.markers)) {
    assert.equal(present, true, `the packaged app.asar must carry the T-524 marker: ${marker}`);
  }

  const profile = makeProfile();
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, ...QUIET_LAUNCH_ARGS],
    cwd: profile,
    env: launchEnvironment(profile, path.join(profile, "customization")),
    timeout: 120_000,
  });
  installQuietWindows(app);
  const pid = app.process().pid;
  try {
    const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath("userData"));
    assert.equal(
      path.resolve(userData),
      path.resolve(profile),
      "the packaged app runs on its own disposable profile",
    );
    record("profile", { profile, userData: path.resolve(userData), pid });

    // 2. The real preload bridge of the shipped app, from its own renderer.
    const deadline = Date.now() + 120_000;
    let page = null;
    while (Date.now() < deadline && !page) {
      for (const candidate of app.windows()) {
        try {
          const bridged = await candidate.evaluate(
            () =>
              typeof window.zcode?.reportHostRetryFailure === "function" &&
              typeof window.zcode?.cancelHostRetryEpisode === "function",
          );
          if (bridged) {
            page = candidate;
            break;
          }
        } catch {
          // still navigating
        }
      }
      if (!page) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(page, "the packaged renderer exposed the Host retry bridge");
    record("bridge", { url: page.url(), retryBridge: true });

    // 3. The settlement channel T-524's completion path uses, exercised on the
    //    shipped main process: schedule durably, refuse a not-due claim, then
    //    cancel the attempt-scoped episode as terminal.
    const report = await page.evaluate(
      (payload) => window.zcode.reportHostRetryFailure(payload),
      {
        projectKey: PROJECT_KEY,
        sessionId: SESSION_ID,
        commandId: EPISODE_COMMAND,
        reason: "T-525 packaged settlement channel",
        failureKind: "transient",
        retryAfterMs: 3_600_000,
        maxAttempts: 8,
      },
    );
    record("episode-reported", { report });
    const episodeId = report?.episode?.episodeId ?? null;
    assert.ok(episodeId, "the Host returned a durable episode identity");
    assert.equal(report?.episode?.status, "scheduled", "a transient failure is scheduled, not blocked");
    assert.equal(report?.episode?.sessionId, SESSION_ID, "the episode is attempt-scoped to its session");

    const retryFile = path.join(profile, "zaicode-host-retry-episodes.json");
    const durableScheduled = JSON.parse(fs.readFileSync(retryFile, "utf8"));
    const durableEpisode = durableScheduled.episodes.find((row) => row.episodeId === episodeId);
    record("episode-durable", { retryFile, status: durableEpisode?.status ?? null });
    assert.equal(durableEpisode?.status, "scheduled", "the Host committed the deadline to disk");

    const notDue = await page
      .evaluate((id) => window.zcode.claimHostRetryEpisode({ episodeId: id }).then(() => "CLAIMED", (error) => String(error?.message ?? error)), episodeId);
    record("claim-not-due", { outcome: notDue });
    assert.match(notDue, /NOT_DUE|not due/i, "a retry that is not due cannot be dispatched");

    const cancelled = await page.evaluate(
      (id) => window.zcode.cancelHostRetryEpisode({ episodeId: id }),
      episodeId,
    );
    record("episode-cancelled", { cancelled });
    const durableCancelled = JSON.parse(fs.readFileSync(retryFile, "utf8"));
    const afterCancel = durableCancelled.episodes.find((row) => row.episodeId === episodeId);
    assert.equal(afterCancel?.status, "cancelled", "terminal settlement is durable, not renderer-local");

    const claimAfterCancel = await page
      .evaluate((id) => window.zcode.claimHostRetryEpisode({ episodeId: id }).then(() => "CLAIMED", (error) => String(error?.message ?? error)), episodeId);
    record("claim-after-cancel", { outcome: claimAfterCancel });
    assert.match(
      claimAfterCancel,
      /TERMINAL|cancelled/i,
      "a settled episode can never be claimed again: no stale retry resurrects closed work",
    );

    evidence.lanes.laneB = "PASS";
    evidence.lanes.endToEndGoalVerify = "NOT_EXECUTED";
    evidence.notExecuted = {
      endToEndGoalVerify:
        "a verified goal-verify pass needs an authorized provider credential or a deterministic SAIPEN goal-verify fixture; this host has neither, so the 'completed goal -> zero automatic /goal sends' leg is not claimed here",
      laneC:
        "real OS focus change, minimize/restore and background throttling need a separate authorized Windows desktop; a profile-only run cannot prove them",
    };
  } finally {
    try {
      await app.close();
    } catch {
      // the app may already be gone
    }
    killTree(pid);
  }

  evidence.finishedAt = new Date().toISOString();
  evidence.verdict = {
    laneB: evidence.lanes.laneB,
    laneC: "BLOCKED",
    endToEndGoalVerify: evidence.lanes.endToEndGoalVerify,
    terminalDispatchCount: "NOT_MEASURED_END_TO_END",
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`[t525] receipt: ${receiptPath}`);
  console.log(`[t525] laneB=${evidence.lanes.laneB} laneC=${evidence.verdict.laneC}`);
}

main().catch((error) => {
  console.error(`[t525] FAILED: ${error?.stack ?? error}`);
  process.exit(1);
});
