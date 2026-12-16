// T-521 packaged acceptance: a real failing session must make the Host execution
// lease bind to the executor's own run and settle from that run's real terminal,
// observed in main's durable lease file.
//
//   node packages/desktop/scripts/verify-t521-host-settlement.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--timeout SECONDS] [--keep]
//
// The fixture:
//
//   1. a local OpenAI-compatible stub fails every request with a request-shaped
//      400, so the operator turn ends in one real terminal failure and the
//      failure carries its commit fact (`streamOutputCommitted: false`);
//   2. the background supervisor's invalid-request recovery dispatches the
//      failed session autonomously (admission -> Host execution lease);
//   3. that recovery reaches the stub and fails the same way, so its terminal is
//      a real provider failure;
//   4. the script requires a durable lease whose command is the supervisor's
//      recovery, bound to the executor's run id (markExecuting) and settled by
//      that terminal, with no command admitted twice while still live.
//
// Own throw-away profile, own workspace, own provider stub. No paid calls.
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
  option("--receipt") ?? path.join(path.dirname(path.dirname(executablePath)), "t521-lease-receipt.json");
const timeoutSeconds = Number(option("--timeout") ?? 240);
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

/**
 * Every request is a fast request-shaped 400, so the operator turn fails in one
 * attempt and the supervisor's recovery turn also ends in one terminal failure
 * instead of the engine's retry ladder.
 */
async function startStubProvider() {
  const state = { port: 0, baseUrl: "", requests: [], failed: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.requests.push({ at: Date.now(), bytes: body.length, body: body.slice(-400), full: body });
      res.on("error", () => undefined);
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub: only chat completions" } }));
        return;
      }
      await sleep(400);
      state.failed += 1;
      if (res.destroyed) return;
      // Request-shaped (pre-commit) rejection: one terminal failure, no ladder.
      res.writeHead(400, { "content-type": "application/json", "x-should-retry": "false" });
      res.end(
        JSON.stringify({
          error: {
            message: "unsupported request parameter: reasoning_effort is not supported by this model",
            type: "invalid_request_error",
            code: "invalid_request_error",
          },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.port = server.address().port;
  state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
  return { state, server };
}

function writeStubProviderConfig(profile, baseUrl) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t521-stub": {
        id: "t521-stub",
        name: "T-521 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t521-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-521 stub model",
            attachment: false,
            tool_call: false,
            limit: { context: 200000, output: 8192 },
            modalities: { input: ["text"], output: ["text"] },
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
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t521 ${path.basename(profile)}`,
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
    // One transport attempt per turn: the fixture needs a terminal provider
    // failure, not the engine's ten-attempt retry ladder.
    ZCODE_MODEL_RETRY_MAX_RETRIES: "0",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
    // No model router: the recovery would otherwise switch to the free models of the profile's own
    // router, a real vendor, and the run under test would never reach the stub.
    ZAICODE_ROUTER_URL: "http://router.invalid",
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
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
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
      const consoleMessages = [];
      app.on("window", (window) => {
        window.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 500)));
        window.on("console", (message) => {
          if (consoleMessages.length >= 2_000) return;
          consoleMessages.push({ at: Date.now(), type: message.type(), text: message.text().slice(0, 600) });
        });
      });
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
      return { app, page, pid, pageErrors, consoleMessages };
    } catch (error) {
      lastError = error;
      // A previous fixture instance may still hold the profile lock.
      await sleep(4_000);
    }
  }
  throw lastError;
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

function leaseFile(profile) {
  // `ZCODE_DESKTOP_USER_DATA_DIR` is the fixture profile, so Electron's userData
  // (where the lease store lives) is the profile root.
  return path.join(profile, "zaicode-host-execution-leases.json");
}

/** Reads the durable lease file; null while it is absent or mid-write. */
function readLeases(profile) {
  const file = leaseFile(profile);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed.leases) ? parsed : null;
  } catch {
    return null;
  }
}

function profileDatabase(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(profile, ".zaicode", "v2", "tasks-index.sqlite"), {
    readOnly: true,
  });
  return db;
}

/** The fixture session id from the profile's own tasks index (the lease filter). */
function fixtureSessionId(profile) {
  try {
    const db = profileDatabase(profile);
    try {
      const row = db
        .prepare(
          "select task_id from tasks where lower(workspace_key) like '%t521-workspace%' order by created_at desc limit 1",
        )
        .get();
      return row?.task_id ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** The task's persisted status (running/error/completed), for phase evidence. */
function fixtureTaskStatus(profile, sessionId) {
  try {
    const db = profileDatabase(profile);
    try {
      const row = db.prepare("select task_status from tasks where task_id = ?").get(sessionId);
      return row?.task_status ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** The sidebar's own recovery projection: why the session is (not) continuing. */
async function recoveryProbe(page) {
  return page
    .evaluate(() => {
      const rows = [...document.querySelectorAll('[data-testid^="task-item-"]')].map((row) => {
        const recovery = row.querySelector("[data-recovery-status]");
        return {
          testId: row.getAttribute("data-testid"),
          dataRecoveryStatus: recovery?.getAttribute("data-recovery-status") ?? null,
          recoveryTitle: recovery?.getAttribute("title") ?? null,
          text: (row.textContent ?? "").trim().slice(0, 160),
        };
      });
      const toasts = [...document.querySelectorAll("[data-sonner-toast], [role='status']")]
        .map((node) => (node.textContent ?? "").trim().slice(0, 200))
        .filter(Boolean);
      return {
        rows,
        toasts,
        prefs: (() => {
          try {
            const raw = localStorage.getItem("zaicode-ui-prefs-v1");
            const parsed = raw ? JSON.parse(raw) : null;
            return parsed ? { autoRetry: parsed.autoRetry, resumeAfterCrash: parsed.resumeAfterCrash } : null;
          } catch {
            return null;
          }
        })(),
      };
    })
    .catch((error) => ({ error: String(error?.message ?? error) }));
}

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(250);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

/** The app's own main log tail, so a failed run explains itself. */
function appLogTail(profile, lines = 160) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith(".log")) {
        try {
          const stat = fs.statSync(full);
          found.push({ full, mtime: stat.mtimeMs, size: stat.size });
        } catch {
          // racing writer
        }
      }
    }
  };
  walk(profile, 0);
  found.sort((left, right) => right.mtime - left.mtime);
  return found.slice(0, 2).map((entry) => {
    try {
      const text = fs.readFileSync(entry.full, "utf8");
      return { file: entry.full, tail: text.split(/\r?\n/).slice(-lines).join("\n") };
    } catch {
      return { file: entry.full, tail: "<unreadable>" };
    }
  });
}

/** Overlap duplicate: a second admission of one command while the first attempt
 * of it had not settled yet. Sequential retries of the same episode are not
 * duplicates -- the lease store refuses overlap, so this must stay zero. */
function overlappingDispatches(observations) {
  const byCommand = new Map();
  for (const entry of observations) {
    const list = byCommand.get(entry.commandId) ?? [];
    list.push(entry);
    byCommand.set(entry.commandId, list);
  }
  let duplicates = 0;
  for (const list of byCommand.values()) {
    list.sort((left, right) => left.requestedAt - right.requestedAt);
    for (let index = 1; index < list.length; index += 1) {
      const previous = list[index - 1];
      if (previous.settledAt === null || list[index].requestedAt < previous.settledAt) duplicates += 1;
    }
  }
  return duplicates;
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t521-"));
  const workspace = path.join(profile, "t521-workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "T-521 fixture\n");
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  fs.writeFileSync(path.join(profile, "zaicode-router-host.json"), JSON.stringify({ mode: "shared" }));
  if (outDir) fs.mkdirSync(outDir, { recursive: true });

  const report = {
    schema: "zaicode-t521-lease/1",
    at: new Date().toISOString(),
    executable: executablePath,
    fixtureOnly: true,
    checks: {},
    phases: {},
    observations: [],
    errors: [],
  };
  const stub = await startStubProvider();
  writeStubProviderConfig(profile, stub.state.baseUrl);
  let handle = null;
  try {
    handle = await openApp(profile, workspace);
    report.phases.prefsAtLaunch = (await recoveryProbe(handle.page)).prefs;

    // A real operator turn that fails at the provider; the autonomous run under
    // test is the supervisor's recovery of that session.
    const marker = "T521-FAIL-MARK a session whose turn fails at the provider";
    await sendMessage(handle.page, marker);
    const sendAt = Date.now();
    await waitFor(
      () => stub.state.requests.some((request) => request.at >= sendAt),
      120_000,
      "the first provider request of the fixture turn",
    );
    await waitFor(() => stub.state.failed >= 1, 120_000, "the fixture turn to fail at the provider");
    report.phases.firstFailureAt = Date.now();
    report.checks.sessionId = fixtureSessionId(profile);
    await sleep(2_500);
    report.phases.taskStatusAfterFailure = fixtureTaskStatus(profile, report.checks.sessionId);
    // The session briefs are projected for the open project view: mount the
    // session row so the supervisor sees the failed session at all.
    const row = handle.page.locator(`[data-testid="task-item-${report.checks.sessionId}"]`).first();
    await waitFor(async () => (await row.count()) > 0, 60_000, "the failed session row");
    await row.click({ timeout: 20_000 }).catch(() => undefined);
    await sleep(2_000);
    report.phases.probeAfterOpen = await recoveryProbe(handle.page);

    const seen = new Map(); // leaseId -> observed states, binding and settlement
    const probes = [];
    let lastProbeAt = 0;
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      if (Date.now() - lastProbeAt > 3_000) {
        lastProbeAt = Date.now();
        probes.push({ at: lastProbeAt, ...(await recoveryProbe(handle.page)) });
      }
      const ledger = readLeases(profile);
      if (ledger) {
        for (const lease of ledger.leases) {
          const inFixture =
            lease.sessionId === report.checks.sessionId ||
            String(lease.projectKey ?? "").toLowerCase().includes("t521-workspace");
          if (!inFixture) continue;
          const entry = seen.get(lease.leaseId) ?? {
            leaseId: lease.leaseId,
            commandId: lease.commandId,
            sessionId: lease.sessionId,
            states: [],
            executionId: null,
            requestedAt: lease.requestedAt,
            firstSeenAt: Date.now(),
            settledAt: null,
          };
          if (!entry.states.includes(lease.state)) entry.states.push(lease.state);
          if (lease.executionId) entry.executionId = lease.executionId;
          if (lease.settledAt !== null && lease.settledAt !== undefined) entry.settledAt = lease.settledAt;
          seen.set(lease.leaseId, entry);
        }
      }
      const values = [...seen.values()];
      const settled = values.some((entry) => entry.settledAt !== null && entry.executionId);
      if (settled && stub.state.failed >= 2) break;
      await sleep(150);
    }
    report.probes = probes.slice(-12);
    report.console = handle.consoleMessages
      .filter((message) => /zaicode|recover|lease|execution|task-realtime|replay/i.test(message.text))
      .slice(-120);

    report.observations = [...seen.values()].map((entry) => ({ ...entry, states: [...entry.states] }));
    report.checks.recoveryProviderRequests = Math.max(0, stub.state.failed - 1);
    report.checks.stubRequests = stub.state.requests.length;
    report.checks.requestTimes = stub.state.requests.map((request) => request.at);
    report.checks.sawLease = report.observations.length > 0;
    report.checks.sawSupervisorLease = report.observations.some((entry) =>
      /^(replay-recovery|fallback-switch|auto-recover|auto-retry)/.test(String(entry.commandId ?? "")),
    );
    report.checks.sawExecutingState = report.observations.some(
      (entry) => entry.states.includes("executing") || entry.states.includes("accepted"),
    );
    report.checks.sawExecutionBinding = report.observations.some((entry) => Boolean(entry.executionId));
    report.checks.sawSettlement = report.observations.some(
      (entry) => entry.settledAt !== null && Boolean(entry.executionId),
    );
    report.checks.duplicateDispatches = overlappingDispatches(report.observations);
    report.phases.taskStatusAtEnd = fixtureTaskStatus(profile, report.checks.sessionId);
    report.logs = appLogTail(profile);

    assert.ok(report.checks.recoveryProviderRequests >= 1, "the recovery turn really reached the provider");
    assert.equal(report.checks.sawLease, true, "the failed session acquired a Host execution lease");
    assert.equal(
      report.checks.sawSupervisorLease,
      true,
      "the lease is the supervisor's own recovery command",
    );
    assert.equal(
      report.checks.sawExecutionBinding,
      true,
      "the lease was bound to the executor's run (markExecuting observed)",
    );
    assert.equal(
      report.checks.sawSettlement,
      true,
      "the real terminal settled the bound lease in the durable file",
    );
    assert.equal(report.checks.duplicateDispatches, 0, "no command was dispatched twice while live");

    if (outDir) await handle.page.screenshot({ path: path.join(outDir, "t521-settled.png") }).catch(() => undefined);
    assert.deepEqual(handle.pageErrors, [], "no renderer exceptions");
    report.ok = true;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `PASS host settlement: ${report.observations.length} lease(s), binding + settlement observed, ` +
        `duplicate dispatches 0, ${report.checks.recoveryProviderRequests} failing recovery request(s) -> ${receiptPath}`,
    );
  } catch (error) {
    report.ok = false;
    report.failure = String(error?.message ?? error);
    if (handle && !handle.app.windows().every((window) => window.isClosed())) {
      try {
        report.probes = [...(report.probes ?? []), { at: Date.now(), ...(await recoveryProbe(handle.page)) }];
        report.console = handle.consoleMessages
          .filter((message) => /zaicode|recover|lease|execution|task-realtime|replay/i.test(message.text))
          .slice(-120);
      } catch {
        // evidence only
      }
    }
    try { report.logs = appLogTail(profile); } catch { /* evidence only */ }
    try {
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
      fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    } catch { /* evidence only */ }
    console.error(`FAIL host settlement: ${report.failure}`);
    if (outDir && handle) {
      const page = handle.app.windows().find((window) => !window.isClosed());
      if (page) await page.screenshot({ path: path.join(outDir, "t521-failed.png") }).catch(() => undefined);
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
    if (!keepProfile && resolvedProfile.startsWith(`${resolvedBase}${path.sep}`)) {
      fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } else {
      console.log(`kept profile: ${resolvedProfile}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
