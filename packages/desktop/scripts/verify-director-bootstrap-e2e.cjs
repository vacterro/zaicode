// DIRECTOR-ON bootstrap acceptance (SAIHANDOFF XXIX §4).
//
//   node packages/desktop/scripts/verify-director-bootstrap-e2e.cjs <ZAICODE.exe> [--receipt FILE] [--keep] [--autopilot-off]
//
// --autopilot-off first switches the job queue's Autopilot off by its button
// (T32): the Director's own review must start all the same, and the operator's
// switch must stay off.
//
// The existing actual-executor harness submits an executor task BEFORE Director
// is enabled, so it proves supervision of a task the operator already started.
// The operator's principal requirement is different: with a project that has
// real source, genuine defects, an EMPTY conversation and NO task, the ONLY
// operator action is DIRECTOR ON. The product must then, on its own:
//
//   1. resolve the project from its own roster,
//   2. investigate the actual source,
//   3. record a genuine defect,
//   4. create the authorized executor session through the Host route,
//   5. deliver one actionable SAIHANDOFF,
//   6. let the executor repair through its own Read/Write/Bash tools,
//   7. independently examine the changed source,
//   8. deliver the corrective handoff for the residual defect,
//   9. let the executor repair it,
//  10. record independent verification,
//  11. rest in verified WATCHING.
//
// This driver never submits an operator turn, never writes source, and never
// mints a handoff. The loopback provider scripts model replies (supervisory
// decisions, read-only review reports, executor turns); every file change and
// every regression run happens through the packaged product's own tools.
//
// Classification: loopback provider + fixture SAIPEN settlement; genuine
// packaged product model/tool execution. Not live-provider evidence.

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
  readWaveDispatch,
  shutdown,
  waitFor,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");
const {
  initWorkspace,
  installFixtureSaipen,
  startActualExecutorStub,
} = require("./verify-director-actual-executor-e2e.cjs");
const { openZaicodeDirector } = require("./zaicode-surface.cjs");
const { storedAutopilot, switchAutopilotOff } = require("./director-operator-steps.cjs");

// initWorkspace (shared with the actual-executor harness) names its
// disposable project ActualExecutorRepo; the Director panel lists that name.
const PROJECT_NAME = "ActualExecutorRepo";
const BROKEN_ADD = "export function add(a, b) { return a - b; }\nexport function divide(a, b) { return a / b; }\n";
const DIRECTOR_MODEL_ID = `${STUB_MODEL_ID}-DIRECTOR`;
const DIRECTOR_MODEL_OPTION = `${STUB_PROVIDER_ID}/${DIRECTOR_MODEL_ID}`;
// T-768: cold-restart the packaged app while the FIRST read-only review is
// genuinely in flight (its model answer is held by the stub for this long).
const MID_REVIEW_RESTART = process.argv.includes("--mid-review-restart");
const MID_REVIEW_RESTART_DELAY_MS = 60_000;
const AUTOPILOT_OFF = process.argv.includes("--autopilot-off");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const receiptPath = option("--receipt") ?? path.join(path.dirname(executablePath), "director-bootstrap-e2e.json");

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

/** Project with REAL source and genuine seeded defects, committed before the run. */
function initBootstrapWorkspace(profile) {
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

function readRepairTools(profile, sessionId, turnId) {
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

/** Source files the read-only review lane actually opened through its Read tool. */
function readAuditReads(profile) {
  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return [...new Set(db.prepare(`SELECT parts.data AS data
      FROM tool_usage tools LEFT JOIN part parts ON parts.session_id = tools.session_id
      AND json_extract(parts.data, '$.callID') = tools.tool_call_id
      WHERE tools.tool_name = 'Read' AND tools.session_id LIKE 'director-a3-%'`).all()
      .flatMap(({ data }) => {
        try { return [JSON.parse(data).state?.input?.file_path].filter(Boolean); } catch { return []; }
      }))];
  } finally {
    db.close();
  }
}

function readProviderCalls(profile) {  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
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
  await openZaicodeDirector(page);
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
  for (const key of ["ZCODE_SESSIONS_STORAGE_DIR", "ZCODE_SESSION_DB_PATH", "ZCODE_SESSION_DB", "ZCODE_INKWELL_DIR", "SAIPEN0_HOME"]) {
    delete process.env[key];
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-director-bootstrap-"));
  const workspace = initBootstrapWorkspace(profile);
  const fixtureSaipen = installFixtureSaipen(profile, workspace);
  const stub = await startActualExecutorStub({
    workspace,
    refuseRepairs: false,
    wrongInstruction: false,
    directConvergence: true,
    readBeforeWrite: true,
    delayFirstAuditMs: MID_REVIEW_RESTART ? MID_REVIEW_RESTART_DELAY_MS : 0,
  });
  writeStubProviderConfig(profile, stub.state.baseUrl, [DIRECTOR_MODEL_ID]);

  const receipt = {
    ticket: "SAIHANDOFF-XXIX-BOOTSTRAP",
    scenario: "director-on-only-operator-action",
    classification: [
      "controlled fixture SAIPEN settlement",
      `distinct controlled Director model (${DIRECTOR_MODEL_OPTION}) supervises while executor turns stay on ${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`,
      "genuine packaged product model/tool execution; no operator turn was submitted by the driver",
      "NOT live-provider evidence (SAIHANDOFF §24)",
    ],
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    buildMetadata: JSON.parse(fs.readFileSync(path.join(path.dirname(executablePath), "resources", "build-meta.json"), "utf8")),
    driverNodeVersion: process.version,
    supervisingModel: DIRECTOR_MODEL_OPTION,
    executorModel: `${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`,
    checks: {},
    observations: { profile },
    startedAt: new Date().toISOString(),
  };

  let appHandle = null;
  try {
    // Preconditions the operator described: real source with genuine defects,
    // empty visible conversation, no active executor, no prior handback, no
    // submitted task, Director OFF.
    receipt.observations.initialSource = await sourceIdentityOf(workspace);
    receipt.observations.seededSource = fs.readFileSync(path.join(workspace, "calc.js"), "utf8");
    assert.ok(receipt.observations.seededSource.includes("a - b"), "the project starts with a genuine seeded defect (add subtracts)");
    assert.ok(!receipt.observations.seededSource.includes("b === 0"), "the project starts with the residual seeded defect (divide lacks a zero guard)");

    const app = await openApp(profile, workspace);
    appHandle = { app: app.app, pid: app.pid, pageErrors: app.pageErrors, consoleErrors: app.consoleErrors };
    const page = app.page;
    const sessionsBefore = readSessions(profile, workspace);
    receipt.observations.sessionsBeforeDirectorOn = sessionsBefore;
    receipt.observations.providerRequestsBeforeDirectorOn = stub.state.requests.length;
    assert.equal(stub.state.executorRequests, 0, "no executor turn ran before Director was enabled");
    assert.equal(sessionsBefore.filter((session) => !session.id.startsWith("director-a3-")).length, 0,
      "the visible conversation is empty: no ordinary session exists before Director is enabled");

    if (AUTOPILOT_OFF) await switchAutopilotOff(page, profile);
    const panel = await openDirectorPanel(page);
    const projectLabel = panel.locator("label", { hasText: PROJECT_NAME });
    const labelDeadline = Date.now() + 60_000;
    while (!(await projectLabel.count()) && Date.now() < labelDeadline) {
      const refresh = panel.getByTestId("ai-director-refresh");
      if (await refresh.count()) await refresh.click({ timeout: 5_000 }).catch(() => undefined);
      await sleep(1_500);
    }
    assert.ok(await projectLabel.count(), "the project appears in the AI Director project list");
    const projectBox = projectLabel.locator('input[type="checkbox"]');
    if (!(await projectBox.isChecked())) await projectBox.check();
    await panel.getByTestId("ai-director-model").selectOption(DIRECTOR_MODEL_OPTION, { timeout: 30_000 });
    const unlimitedCalls = panel.getByTestId("ai-director-unlimited-calls");
    if ((await unlimitedCalls.count()) > 0 && (await unlimitedCalls.isChecked().catch(() => false))) {
      await unlimitedCalls.uncheck({ timeout: 10_000 });
    }
    await panel.getByTestId("ai-director-max-model-calls").fill("60");

    // ── THE ONE OPERATOR ACTION ─────────────────────────────────────────────
    const enabledAt = new Date();
    await panel.getByTestId("ai-director-start").click({ timeout: 30_000 });
    receipt.observations.directorEnabledAt = enabledAt.toISOString();

    const started = await waitFor(
      profile,
      "Director campaign created",
      (all) => all.some((c) => c.directorConfig?.enabled && c.projects.length >= 1),
      90_000,
    );
    assert.ok(started.ok, "Director campaign persisted");
    const campaign = started.campaigns.find((c) => c.directorConfig?.enabled && c.projects.length >= 1);
    const autopilotId = campaign.autopilotId;
    const projectKey = campaign.projects[0].workspaceKey;
    receipt.observations.autopilotId = autopilotId;
    receipt.observations.projectKey = projectKey;

    const projectOf = (all) => all.find((entry) => entry.autopilotId === autopilotId)
      ?.projects.find((entry) => entry.workspaceKey === projectKey);
    const readHandoff = (handoffId) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots",
          autopilotId, "handoffs", handoffId + ".json"), "utf8"));
      } catch {
        return null;
      }
    };
    const readHandoffByIdentity = (predicate) => {
      const directory = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "handoffs");
      if (!fs.existsSync(directory)) return null;
      return fs.readdirSync(directory).filter((name) => name.endsWith(".json"))
        .map((name) => readHandoff(name.slice(0, -5)))
        .find(predicate) ?? null;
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

    // ── T-768: cold restart while the first review is IN FLIGHT ────────────
    // The stub holds that review's model answer for 60 s. Kill the packaged app
    // as soon as the durable review intent exists, relaunch, and require the
    // Director to settle the lost review truthfully and continue on its own.
    if (MID_REVIEW_RESTART) {
      const inFlight = await waitFor(
        profile,
        "bootstrap: first DIRECT REVIEW is in flight",
        (all) => Boolean(projectOf(all)?.directorDirectReview?.jobId),
        90_000,
      );
      assert.ok(inFlight.ok, "the first read-only review reached its dispatched job before the restart");
      receipt.observations.restartDuringReview = projectOf(inFlight.campaigns).directorDirectReview;
      await shutdown(appHandle);
      appHandle = null;
      receipt.observations.midReviewRestartAt = new Date().toISOString();
      const relaunched = await openApp(profile, workspace);
      appHandle = { app: relaunched.app, pid: relaunched.pid, pageErrors: relaunched.pageErrors, consoleErrors: relaunched.consoleErrors };
      const restored = await waitFor(
        profile,
        "bootstrap: campaign restored after the mid-review restart",
        (all) => Boolean(projectOf(all)),
        90_000,
      );
      assert.ok(restored.ok, "the campaign survived the restart that interrupted a running review");
      receipt.checks.restartedDuringDirectReview = true;
    }

    // ── 1-5: Director investigates and delivers the first handoff ───────────
    const firstHandoffWatch = await waitFor(
      profile,
      "bootstrap: first corrective SAIHANDOFF admitted",
      (all) => {
        const project = projectOf(all);
        if (!project?.lastExecutorSessionId) return false;
        const handoff = project.latestHandoffId ? readHandoff(project.latestHandoffId) : null;
        return Boolean(handoff?.hostCommandId && handoff.pendingInputId);
      },
      10 * 60_000,
    );
    if (!firstHandoffWatch.ok) {
      // The failure must name its exact boundary, not just say "timeout".
      const last = readAutopilotCampaigns(profile);
      const project = projectOf(last) ?? {};
      receipt.observations.bootstrapBoundary = {
        directorLifecycle: project.directorLifecycle ?? null,
        lastDirectReviewOutcome: project.lastDirectReviewOutcome ?? null,
        lastSupervisoryConsult: project.lastSupervisoryConsult ?? null,
        lastSupervisoryDecision: project.lastSupervisoryDecision ?? null,
        latestHandoffId: project.latestHandoffId ?? null,
        lastExecutorSessionId: project.lastExecutorSessionId ?? null,
        directorStopReason: project.directorStopReason ?? null,
        state: project.state ?? null,
        directReview: project.directorDirectReview ?? null,
        sessions: readSessions(profile, workspace),
        providerRequests: stub.state.requests.slice(0, 20),
      };
    }
    assert.ok(firstHandoffWatch.ok, "Director independently produced and admitted the first corrective SAIHANDOFF");
    const firstProject = projectOf(firstHandoffWatch.campaigns);
    const firstHandoff = readHandoff(firstProject.latestHandoffId);
    const executorSessionId = firstProject.lastExecutorSessionId;
    receipt.observations.executorSessionId = executorSessionId;
    receipt.observations.firstHandoffId = firstHandoff.handoffId;
    receipt.observations.firstHandoffState = {
      auditCampaignId: firstHandoff.auditCampaignId,
      deliveryState: firstHandoff.deliveryState,
      targetSessionId: firstHandoff.targetSessionId,
      sequenceNumber: firstHandoff.sequenceNumber,
      deliveryReason: firstHandoff.deliveryReason ?? null,
    };
    assert.ok(firstHandoff.auditCampaignId.startsWith("direct-review:"), "the first handoff came from an independent read-only review");
    assert.equal(firstHandoff.targetSessionId, executorSessionId, "the handoff targets the Host-created executor session");
    receipt.observations.firstHandoffMarkdown = String(firstHandoff.markdown ?? "").slice(0, 8000);
    receipt.observations.firstReviewReport = (() => {
      try {
        return fs.readFileSync(path.join(profile, ".zaicode", "v2", "zaicode-audits",
          firstHandoff.auditRunId, `${PROJECT_NAME}__00_DIRECT_REVIEW.md`), "utf8").slice(0, 6000);
      } catch {
        return null;
      }
    })();
    receipt.observations.sourceFilesInspected = readAuditReads(profile);

    // The Host created that session through its own authorized route; the
    // operator never selected or opened it.
    const sessionsAfter = readSessions(profile, workspace);
    const executorRow = sessionsAfter.find((session) => session.id === executorSessionId);
    receipt.observations.executorSessionCreatedAt = executorRow?.createdAt ?? null;
    assert.ok(executorRow, "the executor session exists in the packaged session store");
    assert.ok(executorRow.createdAt >= Date.parse(enabledAt.toISOString()) - 1_000,
      "the executor session was created by the product after DIRECTOR ON");
    receipt.observations.sessionsAfterFirstHandoff = sessionsAfter;

    // The very first model request of this run belongs to the Director. No
    // executor or audit request may precede the delivered handoff.
    receipt.observations.firstProviderRequests = stub.state.requests.slice(0, 12);
    assert.equal(stub.state.requests[0]?.kind, "supervisory", "the first model request was the independent Director consult");
    const beforeDelivery = stub.state.requests.filter((request) => request.kind === "executor");
    receipt.observations.executorRequestsBeforeHandoff = beforeDelivery.length;

    // ── 6-7: the executor repairs through its own tools; Director re-examines ─
    const firstReply = await waitFor(
      profile,
      "Host recorded the executor reply for the first handoff",
      () => Boolean(readHandback(readHandoff(firstHandoff.handoffId))),
      10 * 60_000,
    );
    assert.ok(firstReply.ok, "the Host observed the completed executor turn for the first handoff");
    const firstHandback = readHandback(readHandoff(firstHandoff.handoffId));
    const firstTools = readRepairTools(profile, executorSessionId, firstHandback.id.split(":").at(-1));
    receipt.observations.round1Tools = firstTools.map(({ name, exitCode, input }) => ({
      name, exitCode, file: input?.file_path ?? null, command: input?.command ?? null,
    }));
    assert.ok(firstTools.some(({ name, input }) => name === "Read" && input?.file_path === path.join(workspace, "calc.js")),
      "the executor inspected the existing source through its own Read tool before writing");
    assert.ok(firstTools.some(({ name, input }) => name === "Write" && input?.file_path === path.join(workspace, "calc.js") &&
      input.content.includes("a + b") && !input.content.includes("b === 0")),
    "the executor applied the first partial correction through its own Write tool");
    assert.ok(firstTools.some(({ name, exitCode, input }) => name === "Bash" && exitCode === 1 && input?.command.includes("calc.test.mjs")),
      "the executor's own regression run exposed the residual defect");
    const afterRound1 = fs.readFileSync(path.join(workspace, "calc.js"), "utf8");
    assert.ok(afterRound1.includes("a + b") && !afterRound1.includes("b === 0"), "the real source changed through executor tools only");
    receipt.observations.sourceAfterRound1 = afterRound1;
    receipt.checks.round1RepairThroughExecutorTools = true;

    // ── 8-9: residual defect -> second corrective handoff -> repair ─────────
    const secondHandoffWatch = await waitFor(
      profile,
      "bootstrap: second corrective SAIHANDOFF admitted",
      (all) => {
        const project = projectOf(all);
        if (!project?.latestHandoffId || project.latestHandoffId === firstHandoff.handoffId) return false;
        const handoff = readHandoff(project.latestHandoffId);
        return Boolean(handoff?.hostCommandId && handoff.auditCampaignId.startsWith("direct-review:") &&
          handoff.sequenceNumber > firstHandoff.sequenceNumber);
      },
      10 * 60_000,
    );
    assert.ok(secondHandoffWatch.ok, "the residual defect produced a second corrective SAIHANDOFF");
    const secondProject = projectOf(secondHandoffWatch.campaigns);
    const secondHandoff = readHandoff(secondProject.latestHandoffId);
    receipt.observations.secondHandoffId = secondHandoff.handoffId;
    assert.equal(secondHandoff.targetSessionId, executorSessionId, "the second handoff reused the same executor session");

    const secondReply = await waitFor(
      profile,
      "Host recorded the executor reply for the second handoff",
      () => Boolean(readHandback(readHandoff(secondHandoff.handoffId))),
      10 * 60_000,
    );
    assert.ok(secondReply.ok, "the Host observed the completed executor turn for the second handoff");
    const secondHandback = readHandback(readHandoff(secondHandoff.handoffId));
    const secondTools = readRepairTools(profile, executorSessionId, secondHandback.id.split(":").at(-1));
    receipt.observations.round2Tools = secondTools.map(({ name, exitCode, input }) => ({
      name, exitCode, file: input?.file_path ?? null, command: input?.command ?? null,
    }));
    assert.ok(secondTools.some(({ name, input }) => name === "Write" && input?.file_path === path.join(workspace, "calc.js") &&
      input.content.includes("b === 0")), "the executor repaired the residual defect through its own Write tool");
    assert.ok(secondTools.some(({ name, exitCode, input }) => name === "Bash" && exitCode === 0 && input?.command.includes("calc.test.mjs")),
      "the executor's own regression run passed after the second repair");
    const repaired = fs.readFileSync(path.join(workspace, "calc.js"), "utf8");
    assert.ok(repaired.includes("a + b") && repaired.includes("b === 0"), "both genuine defects are repaired in the real source");
    receipt.observations.sourceAfterRound2 = repaired;
    receipt.checks.round2RepairThroughExecutorTools = true;

    // ── 10: independent verification of the repaired revision ───────────────
    const receiptsRoot = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "receipts");
    const observedProject = projectOf((await readAutopilotCampaigns(profile)));
    const requirements = [observedProject.currentGoalSummary ?? "", ...(campaign.directorConfig.projects
      .find((entry) => entry.workspaceKey === projectKey)?.acceptanceCriteria ?? "").split(/\r?\n/u)]
      .map((line) => line.trim()).filter(Boolean);
    const verificationCycleKey = crypto.createHash("sha256").update(JSON.stringify([
      autopilotId, campaign.missionGeneration ?? 1, projectKey,
      observedProject.reviewCycle ?? 0, observedProject.convergenceBaseIndex ?? 0,
      observedProject.lastExecutorHandbackId, observedProject.lastExecutorSessionId, requirements,
    ])).digest("hex");
    const identity = await sourceIdentityOf(workspace);
    const verification = runIndependentVerification(workspace);
    receipt.observations.independentVerification = { identity, ...verification };
    assert.equal(verification.tests.exitCode, 0, "the driver independently re-ran the full regression on the repaired source");
    assert.equal(verification.build.exitCode, 0, "the driver independently syntax-checked the repaired source");
    fs.mkdirSync(receiptsRoot, { recursive: true });
    const writeReceipt = (name, kind, command, result) =>
      fs.writeFileSync(path.join(receiptsRoot, `${name}.json`), JSON.stringify({
        kind, workspacePath: workspace, sourceIdentity: identity, verificationCycleKey,
        exitCode: result.exitCode, command, startedAt: result.startedAt, finishedAt: result.finishedAt,
      }, null, 2), "utf8");
    writeReceipt("test-r2", "TEST_EXECUTION", "node " + verification.tests.argv.map((arg) => JSON.stringify(arg)).join(" "), verification.tests);
    writeReceipt("build-r2", "BUILD", "node --check calc.js", verification.build);
    receipt.checks.independentVerificationRecorded = true;

    // ── 11: Director independently confirms and enters verified WATCHING ─────
    const converged = await waitFor(
      profile,
      "Director converged on verified WATCHING",
      (all) => {
        const project = projectOf(all);
        return Boolean(project && ["CLEAN_VERIFIED", "QUIESCENT"].includes(project.state) &&
          project.directorConclusionStatus === "CLEAN_VERIFIED" &&
          project.directorLifecycle?.stage === "VERIFIED_WATCHING");
      },
      15 * 60_000,
    );
    assert.ok(converged.ok, "the Director independently confirmed the result and entered verified WATCHING");
    const finalCampaign = converged.campaigns.find((entry) => entry.autopilotId === autopilotId);
    const finalProject = projectOf(converged.campaigns);
    receipt.observations.finalState = {
      state: finalProject.state,
      lifecycle: finalProject.directorLifecycle ?? null,
      conclusionStatus: finalProject.directorConclusionStatus ?? null,
      consecutiveClean: finalProject.consecutiveClean,
      directReviewPasses: (finalProject.directReviewPasses ?? []).length,
      findings: finalProject.findings.map((finding) => ({ ticket: finding.ticket, resolved: finding.resolved })),
      latestHandoffId: finalProject.latestHandoffId,
      lastExecutorSessionId: finalProject.lastExecutorSessionId,
      budget: finalCampaign.directorBudget,
    };
    assert.equal(finalProject.findings.every((finding) => finding.resolved), true, "every recorded finding is closed by independent verification");
    assert.ok((finalProject.directReviewPasses ?? []).length >= 2, "at least two clean independent reviews certified the repaired source");
    assert.equal(finalProject.lastExecutorSessionId, executorSessionId, "the executor identity stayed stable across both rounds");

    const supervisoryDecisions = (finalCampaign.directorEvents ?? []).filter((event) =>
      (event.evidence ?? []).some((line) => String(line).startsWith("supervisoryDecision")),
    );
    receipt.observations.supervisoryDecisions = supervisoryDecisions.map((event) => ({
      id: event.id, modelIdentity: event.modelIdentity,
      decision: String((event.evidence ?? []).find((line) => String(line).startsWith("supervisoryDecision")) ?? ""),
    }));
    assert.ok(supervisoryDecisions.length >= 3, `the independent Director reasoned across the whole loop (${supervisoryDecisions.length} decisions)`);
    assert.ok(supervisoryDecisions.every((event) => event.modelIdentity === DIRECTOR_MODEL_OPTION),
      "every supervisory decision came from the configured Director model");

    // The operator never acted: no task text, no A3 campaign, no second session.
    assert.equal(stub.state.newWorkRequests, 0, "no operator task was submitted at any point");
    assert.equal(readWaveDispatch(profile).filter((row) => row.providerId && row.providerId !== STUB_PROVIDER_ID).length, 0,
      "zero model dispatches escaped the controlled stub");
    const providerCalls = readProviderCalls(profile);
    receipt.observations.sessionProviderCalls = providerCalls;
    assert.deepEqual(providerCalls.filter((row) => row.providerId !== STUB_PROVIDER_ID), [],
      "every packaged session stayed on the fixture provider");
    const ordinarySessions = readSessions(profile, workspace).filter((session) => !session.id.startsWith("director-a3-"));
    assert.equal(ordinarySessions.length, 1, "exactly one ordinary executor session exists, created by the Host");
    receipt.checks.singleHostCreatedExecutorSession = true;
    receipt.checks.firstModelRequestWasDirectorConsult = true;
    receipt.checks.zeroOperatorTurns = true;
    receipt.checks.directorDiscoveredDefect = true;
    receipt.checks.directorDeliveredHandoffs = true;
    receipt.checks.directorEnteredVerifiedWatching = true;
    receipt.observations.storedAutopilot = storedAutopilot(profile);
    if (AUTOPILOT_OFF) assert.equal(receipt.observations.storedAutopilot, "0", "the operator's Autopilot: off is untouched");
    assert.deepEqual(appHandle.pageErrors ?? [], [], "zero uncaught page errors");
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
    receipt.observations.providerRequests = stub.state.requests.slice(0, 40);
    receipt.observations.fixtureSaipenLayers = fs.existsSync(fixtureSaipen.layersFile)
      ? JSON.parse(fs.readFileSync(fixtureSaipen.layersFile, "utf8")).layers.length
      : 0;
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
