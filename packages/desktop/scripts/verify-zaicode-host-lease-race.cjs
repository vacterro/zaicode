// Packaged ZAICODE host execution lease race gate (SRC-358/T-510, T-517 acceptance).
//
//   node packages/desktop/scripts/verify-zaicode-host-lease-race.cjs [ZAICODE.exe] [--out DIR] [--red-exe OLD.exe]
//
// The claim under test is the one no unit test can make: in the PACKAGED app,
// two independent renderer windows ask the main process for the same execution
// episode, and exactly one of them is admitted. The renderer never decides; it
// asks over the real preload bridge, the real IPC channel and the real durable
// store, and the loser is denied authority rather than merely hidden in the UI.
//
// It also drives the fencing and lifecycle edges the earlier localStorage lease
// could not provide: a rival cannot acknowledge or release someone else's
// lease, a superseded owner's release cannot delete the newer owner, expiry of
// a claim is reclaimed only when the Host holds no execution, and a restarted
// Host reconciles the previous generation instead of blocking forever.
//
// F01-F15 are NOT invented here: the historical matrix is not in the repository,
// so this gate reports that gap. A new versioned contract
// (specs/zaicode-focus-acceptance-v1.md) restates the focus/retry cases and names
// the lanes; this packaged race only covers its FA-14 contention case.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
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
  positional[0] ?? path.resolve(__dirname, "../dist-accept-t519/win-unpacked/ZAICODE.exe"),
);
const outDir = option("--out") ?? path.join(process.cwd(), ".saipen-tmp");
const redExecutable = option("--red-exe");
// Package-level durability control: pre-seed untrusted lease state.
const corruptState = option("--corrupt-state");

const REQUEST = {
  projectKey: "proj_accept_t519",
  sessionId: "sess_race_t519",
  commandId: "episode-race-1",
  sweepGeneration: 1,
};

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

/** Same throw-away profile discipline as verify-zaicode-boot.cjs. */
function launchEnvironment(profile, customizationDir) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE lease ${path.basename(profile)}`,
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

function makeProfile(label, corruptState) {
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, `zaicode-lease-${label}-`));
  if (corruptState) {
    // SRC-372/T-520 P0-A on the packaged runtime: durable state the Host cannot
    // trust must refuse every admission instead of becoming an empty authority.
    const leaseFile = path.join(profile, "zaicode-host-execution-leases.json");
    fs.writeFileSync(
      leaseFile,
      corruptState === "schema"
        ? JSON.stringify({ schemaVersion: 1, hostGeneration: "host-x" })
        : "{ not json",
    );
  }
  // A lease race must never start paid vendor windows on a throw-away profile.
  fs.writeFileSync(
    path.join(profile, "zaicode-engines.json"),
    JSON.stringify({ keepWindowsRolling: false }),
  );
  return profile;
}

async function launchPackaged(profile) {
  const customizationDir = path.join(profile, "customization");
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, ...QUIET_LAUNCH_ARGS],
    cwd: profile,
    env: launchEnvironment(profile, customizationDir),
    timeout: 90_000,
  });
  installQuietWindows(app);
  const userData = await app.evaluate(({ app }) => app.getPath("userData"));
  assert.equal(
    path.resolve(userData),
    path.resolve(profile),
    "the packaged app runs on its own test profile",
  );
  return app;
}

async function firstBridgePage(app) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    for (const page of app.windows()) {
      try {
        const hasBridge = await page.evaluate(
          () => typeof window.zcode?.acquireHostExecutionLease === "function",
        );
        if (hasBridge) return page;
      } catch {
        // page still navigating
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("no packaged renderer exposed the host execution lease bridge");
}

/**
 * A second independent renderer window. It loads about:blank but the real
 * packaged preload, so it carries its own webContents identity and its own
 * renderer process while talking to the same main-process authority.
 */
async function secondBridgePage(app, existingPages = []) {
  const before = new Set(existingPages);
  const appPath = await app.evaluate(({ app }) => app.getAppPath());
  const preload = path.join(appPath, "out", "preload", "index.cjs");
  const created = await app.evaluate(async ({ BrowserWindow }, { preloadPath, win32 }) => {
    const win = new BrowserWindow({
      width: 900,
      height: 700,
      show: false,
      // The app's zoom-sync IPC assumes a window with the custom title bar; a
      // bare window makes the packaged main throw inside setTitleBarOverlay.
      ...(win32 ? { titleBarStyle: "hidden", titleBarOverlay: true } : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        additionalArguments: ["--device-id=lease-race"],
      },
    });
    await win.loadURL("about:blank");
    return { id: win.id };
  }, { preloadPath: preload, win32: process.platform === "win32" });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    for (const page of app.windows()) {
      if (before.has(page)) continue;
      try {
        const hasBridge = await page.evaluate(
          () => typeof window.zcode?.acquireHostExecutionLease === "function",
        );
        if (hasBridge) return { page, windowId: created.id, preload };
      } catch {
        // the new page is still navigating
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const known = app.windows().map((page) => page.url());
  throw new Error(
    `second renderer window exposed no lease bridge (windows=${JSON.stringify(known)}, windowId=${created.id})`,
  );
}

const acquire = (page, request) =>
  page.evaluate((req) => window.zcode.acquireHostExecutionLease(req), request);
const markAccepted = (page, leaseId) =>
  page.evaluate((id) => window.zcode.markHostExecutionAccepted({ leaseId: id }), leaseId);
const release = (page, leaseId) =>
  page.evaluate((id) => window.zcode.releaseHostExecutionLease({ leaseId: id }), leaseId);
const readDurableFile = (profile) => {
  const target = path.join(profile, "zaicode-host-execution-leases.json");
  if (!fs.existsSync(target)) return null;
  return JSON.parse(fs.readFileSync(target, "utf8"));
};

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  fs.mkdirSync(outDir, { recursive: true });
  const evidence = {
    schema: "zaicode-host-lease-race/1",
    executable: executablePath,
    executableMtime: fs.statSync(executablePath).mtime.toISOString(),
    startedAt: new Date().toISOString(),
    steps: [],
    redControl: null,
    focusAcceptance: {
      historicalMatrix: "NOT_FOUND_IN_REPO",
      contract: "specs/zaicode-focus-acceptance-v1.md",
      executedHere: ["FA-14"],
      laneC: "NOT_EXECUTED",
    },
  };
  const record = (name, observation) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...observation });
  };

  const profile = makeProfile("race", corruptState);
  let app = await launchPackaged(profile);
  let pid = app.process().pid;
  try {
    const pageA = await firstBridgePage(app);
    const second = await secondBridgePage(app, [pageA]);
    const pageB = second.page;
    record("windows", {
      windowA: pageA.url(),
      windowB: pageB.url(),
      secondWindowId: second.windowId,
      preload: second.preload,
      bridgePresent: true,
    });

    // 1. Both windows contend for exactly the same episode.
    if (corruptState) {
      const refused = await acquire(pageA, { ...REQUEST, sessionId: "sess_corrupt_t519" });
      record("durability", { corruptState, outcome: refused?.outcome, lease: refused?.lease ?? null });
      assert.equal(
        refused?.outcome,
        "REFUSED_STATE_UNAVAILABLE",
        "corrupt durable state must refuse admission",
      );
      assert.equal(refused?.lease ?? null, null, "no lease may be issued on untrusted state");
      const leaseFile = path.join(profile, "zaicode-host-execution-leases.json");
      assert.equal(
        fs.readFileSync(leaseFile, "utf8"),
        corruptState === "schema"
          ? JSON.stringify({ schemaVersion: 1, hostGeneration: "host-x" })
          : "{ not json",
        "the untrusted evidence is not silently rewritten",
      );
      result = "PASS";
      return;
    }

    const [first, rival] = await Promise.all([acquire(pageA, REQUEST), acquire(pageB, REQUEST)]);
    const admitted = first.outcome === "ADMITTED" ? first : rival;
    const refused = first.outcome === "ADMITTED" ? rival : first;
    record("race", { first, rival, admitted: admitted.outcome, refused: refused.outcome });
    assert.equal(admitted.outcome, "ADMITTED", "exactly one claimant is admitted");
    assert.equal(refused.outcome, "REFUSED_ACTIVE", "the competing claimant is denied authority");
    assert.ok(!refused.lease || refused.lease.leaseId === admitted.lease.leaseId);

    const rivalPage = first.outcome === "ADMITTED" ? pageB : pageA;
    const ownerPage = first.outcome === "ADMITTED" ? pageA : pageB;

    // 2. A rival cannot acknowledge or release someone else's lease.
    const stolenAck = await markAccepted(rivalPage, admitted.lease.leaseId);
    const stolenRelease = await release(rivalPage, admitted.lease.leaseId);
    record("fencing", { stolenAck: stolenAck.outcome, stolenRelease: stolenRelease.outcome });
    assert.equal(stolenAck.outcome, "REFUSED_STALE_OWNER");
    assert.equal(stolenRelease.outcome, "REFUSED_STALE_OWNER");

    // 3. The owner's acknowledgement keeps the lease live for the rival.
    const acked = await markAccepted(ownerPage, admitted.lease.leaseId);
    assert.equal(acked.lease.state, "accepted");
    const stillRefused = await acquire(rivalPage, { ...REQUEST, commandId: "episode-race-2" });
    record("acknowledged", { acked: acked.lease.state, rivalRetry: stillRefused.outcome });
    assert.equal(stillRefused.outcome, "REFUSED_ACTIVE");

    // 4. A strictly newer sweep generation supersedes, and the replaced owner
    //    cannot delete the newer owner's lease.
    const replacement = await acquire(ownerPage, {
      ...REQUEST,
      commandId: "episode-race-3",
      sweepGeneration: 2,
    });
    assert.equal(replacement.outcome, "ADMITTED");
    const staleRelease = await release(rivalPage, admitted.lease.leaseId);
    const liveAfterStale = await acquire(rivalPage, { ...REQUEST, commandId: "episode-race-4" });
    record("supersede", {
      replacement: replacement.outcome,
      staleRelease: staleRelease.outcome,
      newerStillLive: liveAfterStale.outcome,
    });
    assert.equal(staleRelease.outcome, "REFUSED_STALE_OWNER");
    assert.equal(liveAfterStale.outcome, "REFUSED_ACTIVE");

    // 5. The state change is broadcast back to the other window: one authority,
    //    broadcast is an observer, never a second source of authority.
    await pageA.evaluate(() => {
      window.__hostLeaseEvents = [];
      window.zcode.onHostExecutionLeaseChanged((lease) => {
        window.__hostLeaseEvents.push({ leaseId: lease.leaseId, state: lease.state });
      });
    });
    const released = await release(ownerPage, replacement.lease.leaseId);
    assert.equal(released.outcome, "RELEASED");
    const broadcast = await pageA.evaluate(() => window.__hostLeaseEvents ?? []);
    record("broadcast", { released: released.outcome, events: broadcast });
    assert.ok(
      broadcast.some((event) => event.leaseId === replacement.lease.leaseId),
      "the other window observed the change",
    );

    // 6. A released episode is available again, and the losing window can take
    //    it once the winner is gone: authority moves, it is not shared.
    const readmitted = await acquire(rivalPage, { ...REQUEST, commandId: "episode-race-5" });
    record("release", { outcome: readmitted.outcome });
    assert.equal(readmitted.outcome, "ADMITTED");

    // 7. The durable Host record really holds the observed identities.
    const durable = readDurableFile(profile);
    record("durable", {
      file: path.join(profile, "zaicode-host-execution-leases.json"),
      hostGeneration: durable?.hostGeneration,
      leases: durable?.leases?.map((lease) => ({
        leaseId: lease.leaseId,
        state: lease.state,
        ownerId: lease.ownerId,
        commandId: lease.commandId,
      })),
    });
    assert.equal(durable?.schemaVersion, 1, "the durable lease store is present");
    assert.ok(
      new Set(durable.leases.map((lease) => lease.ownerId)).size >= 2,
      "the record carries more than one renderer owner",
    );
    assert.ok(
      durable.leases.some((lease) => lease.state === "reconciled"),
      "the superseded owner is kept as an audit fact",
    );

    // 8. Main-process restart: the previous generation is reconciled and the
    //    episode is workable again, not blocked forever.
    const liveBeforeRestart = await acquire(pageB, {
      ...REQUEST,
      sessionId: "sess_restart_t519",
      commandId: "episode-before-restart",
    });
    assert.equal(liveBeforeRestart.outcome, "ADMITTED");
    await app.close();
    killTree(pid);

    app = await launchPackaged(profile);
    pid = app.process().pid;
    const restartedPage = await firstBridgePage(app);
    const afterRestart = await acquire(restartedPage, {
      ...REQUEST,
      sessionId: "sess_restart_t519",
      commandId: "episode-after-restart",
      sweepGeneration: 3,
    });
    const durableAfterRestart = readDurableFile(profile);
    const beforeRestartRecord = durableAfterRestart?.leases?.find(
      (lease) => lease.leaseId === liveBeforeRestart.lease.leaseId,
    );
    record("restart", {
      outcome: afterRestart.outcome,
      previousLeaseState: beforeRestartRecord?.state,
      hostGenerationChanged: durableAfterRestart?.hostGeneration !== durable?.hostGeneration,
    });
    assert.equal(afterRestart.outcome, "ADMITTED", "a Host restart never leaves a permanent block");
    assert.equal(beforeRestartRecord?.state, "reconciled", "the lost generation is reconciled");

    if (redExecutable) {
      const redPath = path.resolve(redExecutable);
      assert.ok(fs.existsSync(redPath), `red control executable exists: ${redPath}`);
      const redProfile = makeProfile("red");
      const redApp = await _electron.launch({
        executablePath: redPath,
        args: [`--user-data-dir=${redProfile}`, ...QUIET_LAUNCH_ARGS],
        cwd: redProfile,
        env: launchEnvironment(redProfile, path.join(redProfile, "customization")),
        timeout: 90_000,
      });
      installQuietWindows(redApp);
      try {
        let bridgeSeen = null;
        const deadline = Date.now() + 90_000;
        while (bridgeSeen === null && Date.now() < deadline) {
          for (const page of redApp.windows()) {
            try {
              bridgeSeen = await page.evaluate(
                () => typeof window.zcode?.acquireHostExecutionLease,
              );
              if (bridgeSeen) break;
            } catch {
              // still navigating
            }
          }
          if (!bridgeSeen) await new Promise((resolve) => setTimeout(resolve, 500));
        }
        evidence.redControl = { executable: redPath, bridgeType: bridgeSeen };
        assert.equal(bridgeSeen, "undefined", "the old build exposes no host lease bridge");
      } finally {
        const redPid = redApp.process()?.pid;
        await redApp.close().catch(() => {});
        killTree(redPid);
      }
    }

    evidence.result = "PASS";
  } catch (error) {
    evidence.result = "FAIL";
    evidence.error = String(error?.stack ?? error);
  } finally {
    const livePid = (() => {
      try {
        return app.process()?.pid;
      } catch {
        return pid;
      }
    })();
    await app.close().catch(() => {});
    killTree(livePid ?? pid);
    evidence.finishedAt = new Date().toISOString();
    const receipt = path.join(outDir, "host-lease-race-receipt.json");
    fs.writeFileSync(receipt, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    console.log(`[lease-race] ${evidence.result} -> ${receipt}`);
    for (const step of evidence.steps) console.log(`[lease-race] ${step.name}: ${JSON.stringify(step)}`);
    if (evidence.error) console.error(evidence.error);
  }
  process.exitCode = evidence.result === "PASS" ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
