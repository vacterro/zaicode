// DIRECTOR long-horizon soak (SAIHANDOFF XXIX follow-up / T-767).
//
//   node packages/desktop/scripts/verify-director-soak-e2e.cjs <ZAICODE.exe> [--receipt FILE] [--keep]
//
// Proves the autonomous loop is not a one-shot demo. With a project that
// starts with real defects and an EMPTY conversation:
//
//   1. DIRECTOR ON alone bootstraps the loop (DEVELOPED: bootstrap acceptance).
//   2. After convergence, genuine new operator work reopens the project; the
//      Director re-reviews, verifies, and converges again (cycle 2).
//   3. A cold restart in the MIDDLE of the next cycle must not lose the
//      mission: no operator action after relaunch, the cycle still completes.
//   4. Another cycle converges (cycle 4), proving repeatability.
//   5. Director OFF is authoritative: a later executor handback produces no
//      new handoff and no new review.
//
// The loopback provider scripts model replies and the executor's tool turns;
// every file change and regression run happens through the packaged product's
// own tools. Trusted receipts are written by this driver only after it
// independently re-ran the suite and syntax check on the observed bytes.
//
// Classification: loopback provider + fixture SAIPEN; genuine packaged
// product model/tool execution. Not live-provider evidence.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  STUB_MODEL_ID,
  STUB_PROVIDER_ID,
  openApp,
  readAutopilotCampaigns,
  shutdown,
  waitFor,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");
const {
  initWorkspace,
  installFixtureSaipen,
  startActualExecutorStub,
  submitTurn,
} = require("./verify-director-actual-executor-e2e.cjs");

const PROJECT_NAME = "ActualExecutorRepo";
const BROKEN_ADD = "export function add(a, b) { return a - b; }\nexport function divide(a, b) { return a / b; }\n";
const DIRECTOR_MODEL_ID = `${STUB_MODEL_ID}-DIRECTOR`;
const DIRECTOR_MODEL_OPTION = `${STUB_PROVIDER_ID}/${DIRECTOR_MODEL_ID}`;
const TASKS = [
  { text: "Add multiply(a, b) to calc.js returning a * b. Report when done.", symbol: "multiply", impl: "export function multiply(a, b) { return a * b; }\n" },
  { text: "Add square(a) to calc.js returning a * a. Report when done.", symbol: "square", impl: "export function square(a) { return a * a; }\n" },
  { text: "Add negate(a) to calc.js returning -a. Report when done.", symbol: "negate", impl: "export function negate(a) { return -a; }\n" },
  { text: "Add double(a) to calc.js returning a * 2. Report when done.", symbol: "double", impl: "export function double(a) { return a * 2; }\n" },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const receiptPath = option("--receipt") ?? path.join(path.dirname(executablePath), "director-soak-e2e.json");

const SOURCE_IDENTITY_MODULE = path.resolve(__dirname, "../../shared/dist/node/workspaceSourceIdentity.js");
const sourceIdentityOf = async (cwd) => {
  const { collectWorkspaceSourceIdentity } = await import(pathToFileURL(SOURCE_IDENTITY_MODULE).href);
  const identity = await collectWorkspaceSourceIdentity(cwd);
  if (!identity.identity) return `no-git:${cwd}`;
  return identity.authoritative ? identity.identity : `partial:${identity.identity}`;
};

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function initSoakWorkspace(profile) {
  const dir = initWorkspace(profile);
  fs.writeFileSync(path.join(dir, "calc.js"), BROKEN_ADD, "utf8");
  git(dir, ["add", "calc.js"]);
  git(dir, ["commit", "-m", "seeded fixture source: add subtracts, divide lacks zero guard"]);
  return dir;
}

function readSessions(profile, workspace) {
  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT id, slug, title, time_created AS createdAt FROM session WHERE directory = ?").all(workspace);
  } finally {
    db.close();
  }
}

function readTools(profile, sessionId, turnId) {
  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT tools.tool_name AS name, tools.exit_code AS exitCode, parts.data
      FROM tool_usage tools LEFT JOIN part parts ON parts.session_id = tools.session_id
      AND json_extract(parts.data, '$.callID') = tools.tool_call_id
      WHERE tools.session_id = ? AND tools.turn_id = ? AND tools.status = 'completed' ORDER BY tools.started_at`)
      .all(sessionId, turnId).map(({ name, exitCode, data }) => ({
        name, exitCode, input: data ? JSON.parse(data).state?.input : null,
      }));
  } finally {
    db.close();
  }
}

function readProviderCalls(profile) {
  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT session_id AS sessionId, provider_id AS providerId, model_id AS modelId, COUNT(*) AS calls
      FROM model_usage WHERE session_id IS NOT NULL GROUP BY session_id, provider_id, model_id`).all();
  } finally {
    db.close();
  }
}

async function openDirectorPanel(page) {
  const panel = page.getByTestId("ai-director-panel");
  if ((await panel.count()) && (await panel.isVisible().catch(() => false))) return panel;
  const nav = page.getByTestId("zaicode-sidebar-ai-director");
  if (!(await nav.count())) {
    const openWorkspace = page.getByTestId("zaicode-sidebar-open");
    await openWorkspace.waitFor({ state: "visible", timeout: 60_000 });
    await openWorkspace.click({ timeout: 15_000 });
    await page.waitForTimeout(2_000);
  }
  await page.getByTestId("zaicode-sidebar-ai-director").click({ timeout: 30_000 });
  await page.getByTestId("ai-director-panel").waitFor({ state: "visible", timeout: 60_000 });
  return page.getByTestId("ai-director-panel");
}

async function openChatComposer(page) {
  const composer = page.getByTestId("v4-composer-input");
  if ((await composer.count()) && (await composer.first().isVisible().catch(() => false))) return;
  const toolbarNewTask = page.locator('button[aria-label="New task"]').first();
  const railNew = page.getByTestId("zaicode-rail-new").first();
  const newTask = page.getByTestId("task-new-button").first();
  if (await toolbarNewTask.isVisible().catch(() => false)) await toolbarNewTask.click({ timeout: 15_000 });
  else if (await railNew.isVisible().catch(() => false)) await railNew.click({ timeout: 15_000 });
  else if (await newTask.isVisible().catch(() => false)) await newTask.click({ timeout: 15_000 });
  else await page.keyboard.press("Control+n");
  await composer.first().waitFor({ state: "visible", timeout: 60_000 });
}

async function continueExecutorSession(page, sessionId) {
  await openChatComposer(page);
  const item = page.getByTestId(`task-item-${sessionId}`).first();
  if (await item.count()) {
    await item.click({ timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(1_000);
  }
}

function runIndependentVerification(workspace) {
  const run = (args) => {
    const startedAt = new Date().toISOString();
    try {
      const out = execFileSync(process.execPath, args, { cwd: workspace, encoding: "utf8", windowsHide: true });
      return { exitCode: 0, startedAt, finishedAt: new Date().toISOString(), argv: args, output: out.trim().slice(0, 1000) };
    } catch (err) {
      return { exitCode: err.status ?? 1, startedAt, finishedAt: new Date().toISOString(), argv: args, output: String(err.stdout ?? err.message).trim().slice(0, 400) };
    }
  };
  return { tests: run(["--test", "calc.test.mjs"]), build: run(["--check", "calc.js"]) };
}

async function main() {
  for (const key of ["ZCODE_SESSIONS_STORAGE_DIR", "ZCODE_SESSION_DB_PATH", "ZCODE_SESSION_DB", "ZCODE_INKWELL_DIR", "SAIPEN_HOME"]) {
    delete process.env[key];
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-director-soak-"));
  const workspace = initSoakWorkspace(profile);
  const fixtureSaipen = installFixtureSaipen(profile, workspace);
  const stub = await startActualExecutorStub({
    workspace,
    refuseRepairs: false,
    wrongInstruction: false,
    directConvergence: true,
    readBeforeWrite: true,
    newWorkTasks: TASKS,
    maxNewWorkRequests: 200,
  });
  writeStubProviderConfig(profile, stub.state.baseUrl, [DIRECTOR_MODEL_ID]);

  const receipt = {
    ticket: "T-767-DIRECTOR-SOAK",
    scenario: "director-on + repeated operator work + mid-cycle cold restart + OFF",
    classification: [
      "controlled fixture SAIPEN settlement",
      `distinct controlled Director model (${DIRECTOR_MODEL_OPTION}); executor turns on ${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`,
      "genuine packaged product model/tool execution; loopback provider",
      "NOT live-provider evidence",
    ],
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    buildMetadata: JSON.parse(fs.readFileSync(path.join(path.dirname(executablePath), "resources", "build-meta.json"), "utf8")),
    driverNodeVersion: process.version,
    checks: {},
    cycles: [],
    observations: { profile },
    startedAt: new Date().toISOString(),
  };

  let appHandle = null;
  const launch = async () => {
    const app = await openApp(profile, workspace);
    appHandle = { app: app.app, pid: app.pid, pageErrors: app.pageErrors, consoleErrors: app.consoleErrors };
    return app.page;
  };
  const restart = async () => {
    await shutdown(appHandle);
    appHandle = null;
    receipt.observations.restarts = (receipt.observations.restarts ?? 0) + 1;
    return launch();
  };

  try {
    let currentPage = await launch();
    // A long unattended run can lose its renderer window (idle/app_quit in the
    // packaged profile). The mission is durable, so the driver relaunches and
    // continues from the same profile instead of failing the soak.
    const livePage = async () => {
      if (!currentPage || currentPage.isClosed()) currentPage = await restart();
      return currentPage;
    };
    const page = currentPage;
    const projectOf = (all) => all.find((entry) => entry.autopilotId === autopilotId)
      ?.projects.find((entry) => entry.workspaceKey === projectKey);
    let autopilotId = "";
    let projectKey = "";
    const readHandoff = (handoffId) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots",
          autopilotId, "handoffs", handoffId + ".json"), "utf8"));
      } catch {
        return null;
      }
    };
    const readHandback = (handoff) => {
      if (handoff?.deliveryState !== "EXECUTOR_REPLIED") return null;
      const eventPath = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "director-events.ndjson");
      if (!fs.existsSync(eventPath)) return null;
      const entries = fs.readFileSync(eventPath, "utf8").split(/\r?\n/).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      return entries.find((event) => event.kind === "EXECUTOR_HAND_BACK" &&
        event.evidence.includes(`executorInput ${handoff.pendingInputId}`) &&
        event.evidence.includes(`executorReplyId ${handoff.executorResponseId}`)) ?? null;
    };
    const receiptsRoot = () => path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "receipts");
    const writeTrustedReceipts = async (tag) => {
      const current = (await readAutopilotCampaigns(profile)).find((entry) => entry.autopilotId === autopilotId);
      const project = projectOf((await readAutopilotCampaigns(profile)));
      assert.ok(project.lastExecutorHandbackId, `${tag}: the trusted verifier binds its run to an observed handback`);
      const criteria = current.directorConfig.projects.find((entry) => entry.workspaceKey === projectKey).acceptanceCriteria;
      const requirements = [project.currentGoalSummary ?? "", ...criteria.split(/\r?\n/)].map((line) => line.trim()).filter(Boolean);
      const verificationCycleKey = crypto.createHash("sha256").update(JSON.stringify([
        autopilotId, current.missionGeneration ?? 1, projectKey, project.reviewCycle ?? 0, project.convergenceBaseIndex ?? 0,
        project.lastExecutorHandbackId, project.lastExecutorSessionId, requirements,
      ])).digest("hex");
      const identity = await sourceIdentityOf(workspace);
      const verification = runIndependentVerification(workspace);
      assert.equal(verification.tests.exitCode, 0, `${tag}: independent regression PASS`);
      assert.equal(verification.build.exitCode, 0, `${tag}: independent syntax check PASS`);
      assert.equal(await sourceIdentityOf(workspace), identity, `${tag}: source stable during verification`);
      // The product's trust resolver looks up the receipts NAMED BY THE
      // EXECUTOR'S OWN CLAIM on this source. Write the driver's independent
      // evidence under exactly those refs, or the claim stays unverifiable.
      const claim = JSON.parse(fs.readFileSync(path.join(workspace, ".zaicode", "director-verification.json"), "utf8"));
      assert.equal(claim.sourceIdentity, identity, `${tag}: the executor claim is bound to the verified source`);
      const testRef = claim.testReceiptRef ?? `test-${tag}`;
      const buildRef = claim.buildReceiptRef ?? `build-${tag}`;
      fs.mkdirSync(receiptsRoot(), { recursive: true });
      const write = (name, kind, command, result) =>
        fs.writeFileSync(path.join(receiptsRoot(), `${name}.json`), JSON.stringify({
          kind, workspacePath: workspace, sourceIdentity: identity, verificationCycleKey,
          exitCode: result.exitCode, command, startedAt: result.startedAt, finishedAt: result.finishedAt,
        }, null, 2), "utf8");
      write(testRef, "TEST_EXECUTION", "node " + verification.tests.argv.map((arg) => JSON.stringify(arg)).join(" "), verification.tests);
      write(buildRef, "BUILD", "node --check calc.js", verification.build);
      return { tag, identity, verificationCycleKey, testRef, buildRef };
    };

    // ── cycle 1: DIRECTOR ON only (empty conversation) ──────────────────────
    const sessionsBefore = readSessions(profile, workspace);
    assert.equal(sessionsBefore.length, 0, "the conversation is empty before DIRECTOR ON");
    const panel = await openDirectorPanel(page);
    const projectLabel = panel.locator("label", { hasText: PROJECT_NAME });
    const labelDeadline = Date.now() + 60_000;
    while (!(await projectLabel.count()) && Date.now() < labelDeadline) {
      const refresh = panel.getByTestId("ai-director-refresh");
      if (await refresh.count()) await refresh.click({ timeout: 5_000 }).catch(() => undefined);
      await sleep(1_500);
    }
    assert.ok(await projectLabel.count(), "the project appears in the list");
    const projectBox = projectLabel.locator('input[type="checkbox"]');
    if (!(await projectBox.isChecked())) await projectBox.check();
    await panel.getByTestId("ai-director-model").selectOption(DIRECTOR_MODEL_OPTION, { timeout: 30_000 });
    // Long-horizon: UNTIL_CLEAN with the explicit call ceiling OFF (unlimited).
    const unlimitedCalls = panel.getByTestId("ai-director-unlimited-calls");
    if ((await unlimitedCalls.count()) > 0 && !(await unlimitedCalls.isChecked().catch(() => false))) {
      await unlimitedCalls.check({ timeout: 10_000 });
    }
    const enabledAt = new Date().toISOString();
    await panel.getByTestId("ai-director-start").click({ timeout: 30_000 });
    receipt.observations.directorEnabledAt = enabledAt;

    const started = await waitFor(profile, "Director campaign created",
      (all) => all.some((c) => c.directorConfig?.enabled && c.projects.length >= 1), 90_000);
    assert.ok(started.ok, "Director campaign persisted");
    const campaign = started.campaigns.find((c) => c.directorConfig?.enabled && c.projects.length >= 1);
    autopilotId = campaign.autopilotId;
    projectKey = campaign.projects[0].workspaceKey;
    receipt.observations.autopilotId = autopilotId;
    receipt.observations.projectKey = projectKey;

    // Bootstrap defect cycle (same loop as the bootstrap acceptance).
    const firstHandoffWatch = await waitFor(profile, "bootstrap handoff admitted", (all) => {
      const project = projectOf(all);
      if (!project?.lastExecutorSessionId) return false;
      const handoff = project.latestHandoffId ? readHandoff(project.latestHandoffId) : null;
      return Boolean(handoff?.hostCommandId && handoff.pendingInputId && project.lastExecutorSessionId !== null);
    }, 10 * 60_000);
    assert.ok(firstHandoffWatch.ok, "cycle 1: first corrective handoff admitted");
    const executorSessionId = projectOf(firstHandoffWatch.campaigns).lastExecutorSessionId;
    receipt.observations.executorSessionId = executorSessionId;
    const firstHandoff = readHandoff(projectOf(firstHandoffWatch.campaigns).latestHandoffId);
    assert.ok(readHandback(readHandoff(firstHandoff.handoffId)) ||
      await waitFor(profile, "first executor reply", () => Boolean(readHandback(readHandoff(firstHandoff.handoffId))), 10 * 60_000).then((r) => r.ok),
      "cycle 1: executor replied to the first handoff");
    // Residual defect handoff.
    const secondHandoffWatch = await waitFor(profile, "second corrective handoff", (all) => {
      const project = projectOf(all);
      if (!project?.latestHandoffId || project.latestHandoffId === firstHandoff.handoffId) return false;
      const handoff = readHandoff(project.latestHandoffId);
      return Boolean(handoff?.hostCommandId && handoff.sequenceNumber > firstHandoff.sequenceNumber);
    }, 10 * 60_000);
    assert.ok(secondHandoffWatch.ok, "cycle 1: second corrective handoff admitted");
    const secondHandoff = readHandoff(projectOf(secondHandoffWatch.campaigns).latestHandoffId);
    assert.ok(await waitFor(profile, "second executor reply",
      () => Boolean(readHandback(readHandoff(secondHandoff.handoffId))), 10 * 60_000).then((r) => r.ok),
      "cycle 1: executor replied to the second handoff");
    const repaired1 = await waitFor(profile, "cycle 1 repaired source",
      () => fs.readFileSync(path.join(workspace, "calc.js"), "utf8").includes("b === 0"), 30_000);
    assert.ok(repaired1.ok, "cycle 1: both seeded defects repaired through executor tools");
    receipt.cycles.push({ cycle: 1, kind: "bootstrap", receipts: await writeTrustedReceipts("c1") });
    const cycle1 = await waitFor(profile, "cycle 1 converged", (all) => {
      const project = projectOf(all);
      return Boolean(project && project.state === "CLEAN_VERIFIED" && project.directorConclusionStatus === "CLEAN_VERIFIED" &&
        project.directorLifecycle?.stage === "VERIFIED_WATCHING" && project.consecutiveClean >= 2);
    }, 5 * 60_000);
    assert.ok(cycle1.ok, "cycle 1 converged to verified WATCHING");
    receipt.cycles[0].source = await sourceIdentityOf(workspace);
    receipt.checks.bootstrapCycleConverged = true;

    // ── cycle 2: genuine new operator work reopens the loop ─────────────────
    const cycleStart = async (task, previousSource) => {
      await continueExecutorSession(await livePage(), executorSessionId);
      await submitTurn(await livePage(), task.text);
      const wrote = await waitFor(profile, `task ${task.symbol} implemented`, () => {
        try { return fs.readFileSync(path.join(workspace, "calc.js"), "utf8").includes(`export function ${task.symbol}`); } catch { return false; }
      }, 5 * 60_000);
      assert.ok(wrote.ok, `${task.symbol}: executor committed the task through its own Write tool`);
      const handback = await waitFor(profile, `${task.symbol} handback observed by Director`, (all) => {
        const project = projectOf(all);
        return Boolean(project && project.lastExecutorHandbackId && project.lastExecutorReplySummary?.includes(`Implemented ${task.symbol}`));
      }, 5 * 60_000);
      assert.ok(handback.ok, `${task.symbol}: Director observed the new executor handback`);
      const project = projectOf(handback.campaigns);
      // The durable proof of reopening is the new review cycle, not one
      // snapshot's transient state.
      receipt.observations[`${task.symbol}ReopenState`] = project.state;
      const identity = await sourceIdentityOf(workspace);
      assert.notEqual(identity, previousSource, `${task.symbol}: the source genuinely changed`);
      return { identity, project };
    };
    const convergeCycle = async (label, timeoutMs = 5 * 60_000) => {
      const converged = await waitFor(profile, `${label} converged`, (all) => {
        const project = projectOf(all);
        return Boolean(project && project.state === "CLEAN_VERIFIED" && project.directorConclusionStatus === "CLEAN_VERIFIED" &&
          project.directorLifecycle?.stage === "VERIFIED_WATCHING" && project.consecutiveClean >= 2);
      }, timeoutMs);
      assert.ok(converged.ok, `${label} converged to verified WATCHING`);
      const project = projectOf(converged.campaigns);
      assert.equal(project.lastExecutorSessionId, executorSessionId, `${label}: executor identity stayed stable`);
      return project;
    };

    let previousSource = receipt.cycles[0].source;
    const c2 = await cycleStart(TASKS[0], previousSource);
    receipt.cycles.push({ cycle: 2, kind: "new-work", task: TASKS[0].text, source: c2.identity, receipts: await writeTrustedReceipts("c2") });
    await convergeCycle("cycle 2");
    previousSource = c2.identity;
    receipt.checks.newWorkReopenedAndConverged = true;

    // ── cycle 3: cold restart in the MIDDLE of the cycle ────────────────────
    const c3 = await cycleStart(TASKS[1], previousSource);
    receipt.cycles.push({ cycle: 3, kind: "new-work + mid-cycle cold restart", task: TASKS[1].text, source: c3.identity,
      receipts: await writeTrustedReceipts("c3") });
    const passesBefore = c3.project.directReviewPasses?.length ?? 0;
    const firstClean = await waitFor(profile, "cycle 3 first clean direct pass",
      (all) => (projectOf(all)?.directReviewPasses?.length ?? 0) > passesBefore, 5 * 60_000);
    assert.ok(firstClean.ok, "cycle 3: one clean review landed before the restart");
    const page2 = await restart();
    currentPage = page2;
    const restored = await waitFor(profile, "campaign restored after mid-cycle cold restart",
      (all) => Boolean(projectOf(all) && projectOf(all).lastExecutorSessionId === executorSessionId), 3 * 60_000);
    assert.ok(restored.ok, "cycle 3: the campaign and executor identity survived the cold restart");
    receipt.checks.midCycleRestartRestoredMission = true;
    await convergeCycle("cycle 3 (after restart)", 8 * 60_000);
    receipt.checks.missionResumedWithoutOperator = true;
    previousSource = c3.identity;

    // ── cycle 4: repeatability ──────────────────────────────────────────────
    const c4 = await cycleStart(TASKS[2], previousSource);
    receipt.cycles.push({ cycle: 4, kind: "new-work", task: TASKS[2].text, source: c4.identity, receipts: await writeTrustedReceipts("c4") });
    await convergeCycle("cycle 4");
    previousSource = c4.identity;
    receipt.checks.repeatedCyclesConverge = true;

    // ── OFF is authoritative, tested while the mission is LIVE ──────────────
    // The OFF control is enabled for a live campaign: submit genuine new work,
    // wait for the Director to reopen on the handback, then stop it.
    const c5 = await cycleStart(TASKS[3], previousSource);
    receipt.cycles.push({ cycle: 5, kind: "new-work then OFF", task: TASKS[3].text, source: c5.identity });
    const live = await waitFor(profile, "campaign live after reopen", (all) => {
      const project = projectOf(all);
      return Boolean(project && project.state === "RUNNING" && project.lastExecutorHandbackId);
    }, 2 * 60_000);
    assert.ok(live.ok, "the campaign is live before OFF");
    const panel2 = await openDirectorPanel(await livePage());
    await panel2.getByTestId("ai-director-off").click({ timeout: 30_000 });
    const stopped = await waitFor(profile, "Director stopped", (all) => {
      const campaign = all.find((entry) => entry.autopilotId === autopilotId);
      return Boolean(campaign && ["STOPPED", "PAUSED"].includes(campaign.state));
    }, 60_000);
    assert.ok(stopped.ok, "OFF stopped the campaign");
    const handoffCountBefore = (() => {
      const dir = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "handoffs");
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")).length : 0;
    })();
    await continueExecutorSession(await livePage(), executorSessionId);
    await submitTurn(await livePage(), TASKS[2].text.replace(/\. Report when done\.$/u, " with a docstring. Report when done."));
    await sleep(20_000);
    const handoffsAfter = (() => {
      const dir = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "handoffs");
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")).length : 0;
    })();
    receipt.observations.offHandoffCount = { before: handoffCountBefore, after: handoffsAfter };
    assert.equal(handoffsAfter, handoffCountBefore, "OFF produced no new handoff for later executor work");
    receipt.checks.offIsAuthoritative = true;

    const finalCampaign = (await readAutopilotCampaigns(profile)).find((entry) => entry.autopilotId === autopilotId);
    const finalProject = finalCampaign ? projectOf([finalCampaign]) : null;
    receipt.observations.final = {
      state: finalCampaign?.state,
      projectState: finalProject?.state,
      lifecycle: finalProject?.directorLifecycle ?? null,
      findings: (finalProject?.findings ?? []).map((f) => ({ ticket: f.ticket, resolved: f.resolved })),
      directReviewPasses: (finalProject?.directReviewPasses ?? []).length,
      reviewCycle: finalProject?.reviewCycle ?? null,
      budget: finalCampaign?.directorBudget ?? null,
      eventCount: finalCampaign?.directorEvents?.length ?? null,
      eventsTotal: finalCampaign?.directorEventsTotal ?? null,
    };
    assert.equal((finalProject?.findings ?? []).every((f) => f.resolved), true, "every finding stayed resolved across all cycles");
    const sessionsNow = readSessions(profile, workspace).filter((s) => !s.id.startsWith("director-a3-"));
    assert.equal(sessionsNow.length, 1, "exactly one ordinary executor session served every cycle");
    receipt.checks.singleExecutorSessionAcrossCycles = true;
    const providerCalls = readProviderCalls(profile);
    receipt.observations.sessionProviderCalls = providerCalls;
    assert.deepEqual(providerCalls.filter((row) => row.providerId !== STUB_PROVIDER_ID), [],
      "every packaged session stayed on the controlled provider across restarts");
    receipt.checks.allTrafficStayedControlledAcrossRestarts = true;
    assert.deepEqual(appHandle.pageErrors ?? [], [], "zero uncaught page errors after restart");
    receipt.pass = true;
  } catch (error) {
    receipt.pass = false;
    receipt.error = String(error?.stack ?? error).slice(0, 4000);
    process.exitCode = 1;
  } finally {
    if (appHandle) await shutdown(appHandle);
    stub.server.close();
    receipt.finishedAt = new Date().toISOString();
    receipt.durationMs = Date.parse(receipt.finishedAt) - Date.parse(receipt.startedAt);
    receipt.observations.providerRequests = stub.state.requests.slice(0, 80);
    receipt.observations.fixtureSaipenLayers = fs.existsSync(fixtureSaipen.layersFile)
      ? JSON.parse(fs.readFileSync(fixtureSaipen.layersFile, "utf8")).layers.length : 0;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
    console.log(JSON.stringify({ pass: receipt.pass, receiptPath, error: receipt.error ?? null }, null, 2));
    if (!receipt.pass) process.exit(process.exitCode ?? 1);
    if (!process.argv.includes("--keep")) fs.rmSync(profile, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
