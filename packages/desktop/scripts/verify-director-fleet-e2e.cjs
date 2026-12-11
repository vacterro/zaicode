// DIRECTOR five-project Unlimited acceptance (T-767 §2).
//
//   node packages/desktop/scripts/verify-director-fleet-e2e.cjs <ZAICODE.exe> [--receipt FILE] [--keep]
//
// One operator action (Director ON) starts ONE campaign over FIVE projects,
// each with real source and genuine seeded defects. The product must, with
// Unlimited concurrency, independently for every project:
//
//   - open its own read-only review and file a genuine defect,
//   - create/bind its own executor session and deliver a corrective SAIHANDOFF,
//   - let the executor repair through its own tools,
//   - independently re-review and converge to verified WATCHING.
//
// Assertions prove per-project isolation: five distinct executor sessions (one
// per workspace), no A3 campaign, one campaign record, and every model call on
// the controlled provider. The driver never submits an operator turn and never
// edits project source.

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
  installFixtureSaipen,
  startActualExecutorStub,
} = require("./verify-director-actual-executor-e2e.cjs");

const PROJECT_NAMES = ["FleetAlpha", "FleetBravo", "FleetCharlie", "FleetDelta", "FleetEcho"];
const BROKEN_ADD = "export function add(a, b) { return a - b; }\nexport function divide(a, b) { return a / b; }\n";
const TEST_FILE = [
  "import assert from 'node:assert/strict';",
  "import { add, divide } from './calc.js';",
  "import test from 'node:test';",
  "test('add sums', () => { assert.equal(add(2, 3), 5); });",
  "test('divide guards zero', () => { assert.throws(() => divide(1, 0), RangeError); });",
  "",
].join("\n");
const DIRECTOR_MODEL_ID = `${STUB_MODEL_ID}-DIRECTOR`;
const DIRECTOR_MODEL_OPTION = `${STUB_PROVIDER_ID}/${DIRECTOR_MODEL_ID}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const receiptPath = option("--receipt") ?? path.join(path.dirname(executablePath), "director-fleet-e2e.json");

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

function createProject(profile, name) {
  const dir = path.join(profile, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "calc.test.mjs"), TEST_FILE, "utf8");
  fs.writeFileSync(path.join(dir, "README.md"), `# ${name} disposable fleet project\n`, "utf8");
  fs.writeFileSync(path.join(dir, ".gitignore"), "/.zaicode/director-verification.json\n/.saipen/audit/\n", "utf8");
  fs.writeFileSync(path.join(dir, "calc.js"), BROKEN_ADD, "utf8");
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "fleet-e2e@local.invalid"]);
  git(dir, ["config", "user.name", "Fleet E2E"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", `seeded fixture source for ${name}`]);
  return dir;
}

function readSessions(profile) {
  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT id, directory, time_created AS createdAt FROM session").all();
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-director-fleet-"));
  const workspaces = PROJECT_NAMES.map((name) => createProject(profile, name));
  for (const workspace of workspaces) installFixtureSaipen(profile, workspace);
  const stub = await startActualExecutorStub({
    workspace: workspaces[0],
    refuseRepairs: false,
    wrongInstruction: false,
    directConvergence: true,
    readBeforeWrite: true,
    workspaceReceiptRefs: true,
  });
  writeStubProviderConfig(profile, stub.state.baseUrl, [DIRECTOR_MODEL_ID]);

  const receipt = {
    ticket: "T-767-FLEET",
    scenario: "one Director campaign, five projects, Unlimited concurrency, DIRECTOR ON only",
    classification: [
      "controlled fixture SAIPEN settlement",
      `five loopback-controlled projects; Director model ${DIRECTOR_MODEL_OPTION}`,
      "genuine packaged product model/tool execution; loopback provider",
      "NOT live-provider evidence",
    ],
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    driverNodeVersion: process.version,
    checks: {},
    projects: workspaces.map((workspace) => ({ workspace })),
    observations: { profile },
    startedAt: new Date().toISOString(),
  };

  let appHandle = null;
  const launch = async (workspace) => {
    const app = await openApp(profile, workspace);
    appHandle = { app: app.app, pid: app.pid, pageErrors: app.pageErrors, consoleErrors: app.consoleErrors };
    return app.page;
  };

  try {
    // Register the five projects as restored workspace tabs: open once so the
    // app writes its settings, then persist the exact tab list it restores.
    let page = await launch(workspaces[0]);
    await shutdown(appHandle);
    appHandle = null;
    const settingsFile = path.join(profile, ".zcode", "v2", "setting.json");
    assert.ok(fs.existsSync(settingsFile), "the packaged app wrote its settings file");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    settings.lastWorkspaceSession = workspaces.map((workspace) => ({ kind: "local", workspacePath: workspace, workspacePurpose: "project" }));
    settings.recentProjects = workspaces;
    settings.lastActiveTabIndex = 0;
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), "utf8");
    receipt.observations.restoredTabs = workspaces.length;

    page = await launch(workspaces[0]);
    const panel = await openDirectorPanel(page);
    const rows = [];
    const labelDeadline = Date.now() + 90_000;
    while (rows.length < PROJECT_NAMES.length && Date.now() < labelDeadline) {
      const refresh = panel.getByTestId("ai-director-refresh");
      if (await refresh.count()) await refresh.click({ timeout: 5_000 }).catch(() => undefined);
      const checkboxes = panel.locator('input[type="checkbox"][data-testid^="ai-director-project-checkbox-"]');
      if ((await checkboxes.count()) >= PROJECT_NAMES.length) {
        for (let index = 0; index < PROJECT_NAMES.length; index += 1) rows.push(checkboxes.nth(index));
        break;
      }
      await sleep(1_500);
    }
    assert.equal(rows.length, PROJECT_NAMES.length, "all five restored projects appear in the Director roster");
    for (const row of rows) {
      if (!(await row.isChecked())) await row.check({ timeout: 10_000 });
    }
    await panel.getByTestId("ai-director-model").selectOption(DIRECTOR_MODEL_OPTION, { timeout: 30_000 });
    const unlimitedCalls = panel.getByTestId("ai-director-unlimited-calls");
    if ((await unlimitedCalls.count()) > 0 && !(await unlimitedCalls.isChecked().catch(() => false))) {
      await unlimitedCalls.check({ timeout: 10_000 });
    }
    const enabledAt = new Date().toISOString();
    await panel.getByTestId("ai-director-start").click({ timeout: 30_000 });
    receipt.observations.directorEnabledAt = enabledAt;

    const started = await waitFor(profile, "fleet campaign created",
      (all) => all.some((campaign) => campaign.directorConfig?.enabled && campaign.projects.length >= PROJECT_NAMES.length), 90_000);
    assert.ok(started.ok, "one campaign supervises all five projects");
    const campaign = started.campaigns.find((entry) => entry.directorConfig?.enabled && entry.projects.length >= PROJECT_NAMES.length);
    const autopilotId = campaign.autopilotId;
    receipt.observations.autopilotId = autopilotId;
    receipt.observations.concurrency = campaign.directorConfig.budgets;
    receipt.observations.projectKeys = campaign.projects.map((project) => project.workspaceKey);

    const readHandoff = (handoffId) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots",
          autopilotId, "handoffs", handoffId + ".json"), "utf8"));
      } catch {
        return null;
      }
    };
    const projectOf = (all, workspaceKey) => all.find((entry) => entry.autopilotId === autopilotId)
      ?.projects.find((entry) => entry.workspaceKey === workspaceKey);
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
    const writeTrustedReceipts = async (project, tag) => {
      const current = (await readAutopilotCampaigns(profile)).find((entry) => entry.autopilotId === autopilotId);
      const member = projectOf([current], project.workspaceKey);
      assert.ok(member.lastExecutorHandbackId, `${tag}: trusted verifier binds to an observed handback`);
      const criteria = current.directorConfig.projects.find((entry) => entry.workspaceKey === project.workspaceKey).acceptanceCriteria ?? "";
      const requirements = [member.currentGoalSummary ?? "", ...criteria.split(/\r?\n/)].map((line) => line.trim()).filter(Boolean);
      const verificationCycleKey = crypto.createHash("sha256").update(JSON.stringify([
        autopilotId, current.missionGeneration ?? 1, project.workspaceKey, member.reviewCycle ?? 0, member.convergenceBaseIndex ?? 0,
        member.lastExecutorHandbackId, member.lastExecutorSessionId, requirements,
      ])).digest("hex");
      const identity = await sourceIdentityOf(project.workspacePath);
      const verification = runIndependentVerification(project.workspacePath);
      assert.equal(verification.tests.exitCode, 0, `${tag}: independent regression PASS`);
      assert.equal(verification.build.exitCode, 0, `${tag}: independent syntax check PASS`);
      const claim = JSON.parse(fs.readFileSync(path.join(project.workspacePath, ".zaicode", "director-verification.json"), "utf8"));
      assert.equal(claim.sourceIdentity, identity, `${tag}: executor claim bound to verified source`);
      const root = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "receipts");
      fs.mkdirSync(root, { recursive: true });
      const write = (name, kind, command, result) =>
        fs.writeFileSync(path.join(root, `${name}.json`), JSON.stringify({
          kind, workspacePath: project.workspacePath, sourceIdentity: identity, verificationCycleKey,
          exitCode: result.exitCode, command, startedAt: result.startedAt, finishedAt: result.finishedAt,
        }, null, 2), "utf8");
      write(claim.testReceiptRef ?? `test-${tag}`, "TEST_EXECUTION",
        "node " + verification.tests.argv.map((arg) => JSON.stringify(arg)).join(" "), verification.tests);
      write(claim.buildReceiptRef ?? `build-${tag}`, "BUILD", "node --check calc.js", verification.build);
      return { identity, verificationCycleKey, testRef: claim.testReceiptRef, buildRef: claim.buildReceiptRef };
    };

    const canonical = (value) => path.resolve(value).toLowerCase();
    const background = workspaces.map(async (workspacePath) => {
      const workspaceKey = campaign.projects.find((entry) => canonical(entry.workspacePath) === canonical(workspacePath))?.workspaceKey
        ?? workspacePath;
      const record = { workspace: workspacePath, workspaceKey };
      const first = await waitFor(profile, `${workspaceKey}: first handoff admitted`, (all) => {
        const member = projectOf(all, workspaceKey);
        if (!member?.lastExecutorSessionId) return false;
        const handoff = member.latestHandoffId ? readHandoff(member.latestHandoffId) : null;
        return Boolean(handoff?.hostCommandId && handoff.pendingInputId);
      }, 15 * 60_000);
      assert.ok(first.ok, `${workspaceKey}: first corrective handoff admitted`);
      const member1 = projectOf(first.campaigns, workspaceKey);
      const handoff1 = readHandoff(member1.latestHandoffId);
      record.executorSessionId = member1.lastExecutorSessionId;
      record.handoff1 = handoff1.handoffId;
      assert.equal(handoff1.targetSessionId, record.executorSessionId, `${workspaceKey}: handoff targets its own executor`);
      const reply1 = await waitFor(profile, `${workspaceKey}: first executor reply`,
        () => Boolean(readHandback(readHandoff(handoff1.handoffId))), 10 * 60_000);
      assert.ok(reply1.ok, `${workspaceKey}: executor replied to the first handoff`);
      const second = await waitFor(profile, `${workspaceKey}: second handoff admitted`, (all) => {
        const member = projectOf(all, workspaceKey);
        if (!member?.latestHandoffId || member.latestHandoffId === handoff1.handoffId) return false;
        const handoff = readHandoff(member.latestHandoffId);
        return Boolean(handoff?.hostCommandId && handoff.sequenceNumber > handoff1.sequenceNumber);
      }, 10 * 60_000);
      assert.ok(second.ok, `${workspaceKey}: residual defect produced a second handoff`);
      const member2 = projectOf(second.campaigns, workspaceKey);
      const handoff2 = readHandoff(member2.latestHandoffId);
      record.handoff2 = handoff2.handoffId;
      assert.equal(member2.lastExecutorSessionId, record.executorSessionId, `${workspaceKey}: executor identity stayed stable`);
      const reply2 = await waitFor(profile, `${workspaceKey}: second executor reply`,
        () => Boolean(readHandback(readHandoff(handoff2.handoffId))), 10 * 60_000);
      assert.ok(reply2.ok, `${workspaceKey}: executor replied to the second handoff`);
      const repaired = fs.readFileSync(path.join(workspacePath, "calc.js"), "utf8");
      assert.ok(repaired.includes("a + b") && repaired.includes("b === 0"), `${workspaceKey}: both seeded defects repaired by its executor`);
      record.source = await sourceIdentityOf(workspacePath);
      record.receipts = await writeTrustedReceipts({ workspaceKey, workspacePath }, workspaceKey);
      const converged = await waitFor(profile, `${workspaceKey}: converged verified watching`, (all) => {
        const member = projectOf(all, workspaceKey);
        return Boolean(member && member.state === "CLEAN_VERIFIED" && member.directorConclusionStatus === "CLEAN_VERIFIED" &&
          member.directorLifecycle?.stage === "VERIFIED_WATCHING" && member.consecutiveClean >= 2);
      }, 10 * 60_000);
      assert.ok(converged.ok, `${workspaceKey}: converged to verified WATCHING`);
      record.state = projectOf(converged.campaigns, workspaceKey).state;
      return record;
    });
    const results = await Promise.all(background);
    receipt.projects = results;
    receipt.checks.fiveProjectsConverged = results.length === PROJECT_NAMES.length;

    const finalCampaign = (await readAutopilotCampaigns(profile)).find((entry) => entry.autopilotId === autopilotId);
    const sessions = readSessions(profile).filter((session) => !session.id.startsWith("director-a3-"));
    receipt.observations.executorSessions = sessions.map((session) => ({ id: session.id, directory: session.directory }));
    assert.equal(sessions.length, PROJECT_NAMES.length, "exactly one ordinary executor session per project");
    const directories = new Set(sessions.map((session) => session.directory.toLowerCase()));
    for (const record of results) {
      assert.ok(directories.has(record.workspace.toLowerCase()), `${record.workspaceKey}: its executor session belongs to its own workspace`);
    }
    receipt.checks.oneExecutorSessionPerProject = true;
    assert.equal(finalCampaign.projects.filter((member) => member.state === "CLEAN_VERIFIED").length, PROJECT_NAMES.length,
      "all five campaign members are CLEAN_VERIFIED");
    const { DatabaseSync } = require("node:sqlite");
    const jobsDb = new DatabaseSync(path.join(profile, ".zaicode", "v2", "tasks-index.sqlite"), { readOnly: true });
    try {
      const waves = jobsDb.prepare(
        "SELECT json_extract(audit_metadata_json, '$.waveId') AS wave FROM zaicode_jobs WHERE audit_metadata_json IS NOT NULL AND status = 'completed'",
      ).all().map((row) => row.wave);
      assert.deepEqual([...new Set(waves)], ["direct"], "all five projects used only direct read-only reviews (zero A3 waves)");
      receipt.observations.completedWaves = [...new Set(waves)];
    } finally {
      jobsDb.close();
    }
    const providerCalls = readProviderCalls(profile);
    receipt.observations.sessionProviderCalls = providerCalls;
    assert.deepEqual(providerCalls.filter((row) => row.providerId !== STUB_PROVIDER_ID), [],
      "all five projects stayed on the controlled provider");
    receipt.observations.auditCampaigns = 0;
    receipt.checks.allProjectsControlledProvider = true;
    assert.deepEqual(appHandle.pageErrors ?? [], [], "zero uncaught page errors");
    receipt.checks.zeroUncaughtPageErrors = true;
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
    receipt.observations.providerRequests = stub.state.requests.slice(0, 60);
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
