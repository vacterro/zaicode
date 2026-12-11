// T-597 packaged Windows acceptance with a controlled, local-only model fixture.
//
//   node packages/desktop/scripts/verify-t597-ai-director-e2e.cjs <ZAICODE.exe> [--receipt FILE] [--keep]
//
// Exercises the shipped AI Director view against the real Host/A3/Quick3
// services: custom prompt, selected model routing, two clean iterations,
// durable campaign/report state, and renderer/Host restart recovery. The
// fixture is not a real vendor account and this receipt must never be used as
// evidence of production-provider availability.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  PROJECT_NAME,
  STUB_MODEL_ID,
  STUB_PROVIDER_ID,
  openApp,
  readAuditCampaigns,
  readAutopilotCampaigns,
  readWaveDispatch,
  shutdown,
  startStubProvider,
  waitFor,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const executablePath = path.resolve(positional[0] ?? "");
const receiptPath = option("--receipt") ?? path.join(path.dirname(executablePath), "t597-ai-director-e2e.json");
const customPrompt = "T-597 fixture instruction: verify the project acceptance criteria with evidence.";

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function openTestWorkspace(profile) {
  const workspace = path.join(profile, PROJECT_NAME);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# T-597 disposable Director project\n");
  fs.writeFileSync(path.join(workspace, "index.js"), "export const directorFixture = true;\n");
  return workspace;
}

async function openDirectorPanel(page) {
  const panel = page.getByTestId("ai-director-panel");
  if ((await panel.count()) && (await panel.isVisible().catch(() => false))) return panel;
  const directorNav = page.getByTestId("zaicode-sidebar-ai-director");
  if (!(await directorNav.count())) {
    const openWorkspace = page.getByTestId("zaicode-sidebar-open");
    await openWorkspace.waitFor({ state: "visible", timeout: 60_000 });
    await openWorkspace.click({ timeout: 15_000 });
  }
  await directorNav.waitFor({ state: "visible", timeout: 60_000 });
  await directorNav.click({ timeout: 15_000 });
  // T-620: the sidebar now opens the embedded Director workspace, whose default
  // tab is LIVE and whose configuration page is the SETTINGS tab. The panel this
  // scenario drives lives on SETTINGS.
  const settingsTab = page.getByTestId("director-live-tab-settings");
  await settingsTab.waitFor({ state: "visible", timeout: 60_000 });
  await settingsTab.click({ timeout: 15_000 });
  await panel.waitFor({ state: "visible", timeout: 60_000 });
  return panel;
}

async function waitForDirectorInitialLoad(page) {
  await page.waitForFunction(
    () => {
      const state = document.querySelector('[data-testid="ai-director-state"]');
      const refresh = document.querySelector('[data-testid="ai-director-refresh"]');
      return state?.textContent?.trim() !== "..." && refresh instanceof HTMLButtonElement && !refresh.disabled;
    },
    null,
    { timeout: 60_000 },
  );
}

async function main() {
  assert.ok(executablePath && fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const resources = path.join(path.dirname(executablePath), "resources");
  const asarPath = path.join(resources, "app.asar");
  const buildMetaPath = path.join(resources, "build-meta.json");
  assert.ok(fs.existsSync(asarPath), `packaged renderer archive exists: ${asarPath}`);
  assert.ok(fs.existsSync(buildMetaPath), `packaged build identity exists: ${buildMetaPath}`);
  const buildMeta = JSON.parse(fs.readFileSync(buildMetaPath, "utf8"));
  const receipt = {
    ticket: "T-597",
    scope: "packaged AI Director control, model routing, Quick3 clean lifecycle, and durable restart recovery",
    providerClass: "controlled loopback OpenAI-compatible fixture; not a real vendor account",
    executablePath,
    executableSha256: sha256File(executablePath),
    appAsarSha256: sha256File(asarPath),
    buildMeta,
    selectedModel: { providerId: STUB_PROVIDER_ID, modelId: STUB_MODEL_ID },
    customPrompt,
    checks: {},
    observations: {},
    limits: [
      "This deterministic run does not establish access to or behavior of an external paid model account.",
      "The fixture emits no findings; real remediation and the independent blocker project are not exercised by this scenario.",
    ],
  };

  const profileBase = os.tmpdir();
  fs.mkdirSync(profileBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(profileBase, "zaicode-t597-director-"));
  const workspace = openTestWorkspace(profile);
  const stub = await startStubProvider();
  let appHandle = null;
  receipt.profile = profile;
  receipt.workspace = workspace;
  receipt.fixture = {
    baseUrl: stub.state.baseUrl,
    configFile: writeStubProviderConfig(profile, stub.state.baseUrl),
  };

  try {
    const opened = await openApp(profile, workspace);
    appHandle = { app: opened.app, pid: opened.pid };
    receipt.pageErrors = opened.pageErrors;
    receipt.consoleErrors = opened.consoleErrors;
    let page = opened.page;
    let panel = await openDirectorPanel(page);
    await waitForDirectorInitialLoad(page);

    await panel.getByTestId("ai-director-model").selectOption(`${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`, { timeout: 30_000 });
    // The custom-policy textarea appears only after the "Custom instructions"
    // toggle is pressed. Select by test id: the label is localized, so a
    // machine locale (et-EE here) must not hide the control from acceptance.
    await panel.getByTestId("ai-director-custom-policy").click();
    await panel.getByTestId("ai-director-custom-prompt").fill(customPrompt);
    const start = panel.getByTestId("ai-director-start");
    await start.waitFor({ state: "visible", timeout: 30_000 });
    await start.click({ timeout: 15_000 });

    const started = await waitFor(
      profile,
      "a durable Director A3 campaign",
      (campaigns) => campaigns.some((campaign) => campaign.directorConfig?.policy?.text === customPrompt),
      90_000,
    );
    assert.ok(started.ok, "Start created a durable campaign with the selected custom policy");
    const campaign = started.campaigns.find((entry) => entry.directorConfig?.policy?.text === customPrompt);
    assert.ok(campaign);
    receipt.observations.autopilotId = campaign.autopilotId;
    receipt.observations.selectedPolicy = campaign.directorConfig.policy;
    assert.equal(campaign.directorConfig.modelId, `${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`);
    receipt.checks.startCreatesDurableA3 = true;

    const converged = await waitFor(
      profile,
      "Director campaign to converge or reach a terminal block",
      (campaigns) => campaigns.some((entry) =>
        entry.autopilotId === campaign.autopilotId &&
        (entry.state === "CLEAN_VERIFIED" || entry.state === "BLOCKED"),
      ),
      6 * 60_000,
    );
    assert.ok(converged.ok, "the packaged Director reaches a terminal campaign state");
    const finalCampaign = converged.campaigns.find((entry) => entry.autopilotId === campaign.autopilotId);
    assert.equal(
      finalCampaign?.state,
      "CLEAN_VERIFIED",
      `the packaged Director should converge from two audits; actual state=${finalCampaign?.state}`,
    );
    const project = finalCampaign.projects[0];
    assert.equal(project.iterations.filter((iteration) => iteration.outcome === "clean").length, 2);
    assert.equal(new Set(project.iterations.map((iteration) => iteration.runId)).size, 2);
    assert.equal(new Set(project.iterations.map((iteration) => iteration.sourceIdentity)).size, 1);
    receipt.observations.iterations = project.iterations.map((iteration) => ({
      campaignId: iteration.campaignId,
      runId: iteration.runId,
      sourceIdentity: iteration.sourceIdentity,
      outcome: iteration.outcome,
    }));
    receipt.checks.twoDistinctCleanRunsSameSource = true;

    const auditCampaigns = readAuditCampaigns(profile).filter((entry) => project.iterations.some((iteration) => iteration.campaignId === entry.campaignId));
    assert.equal(auditCampaigns.length, 2);
    for (const audit of auditCampaigns) {
      assert.ok(audit.directorPrompt?.text.includes(customPrompt));
      assert.equal(
        audit.directorPrompt?.binding?.fingerprint,
        crypto.createHash("sha256").update(audit.directorPrompt.text, "utf8").digest("hex"),
      );
    }
    receipt.observations.auditCampaigns = auditCampaigns.map((audit) => ({
      campaignId: audit.campaignId,
      runId: audit.runId,
      modelIdentity: audit.effectiveModelIdentity ?? audit.modelIdentity,
      policyFingerprint: audit.directorPrompt?.binding?.fingerprint ?? null,
      waves: audit.waves.map((wave) => ({
        waveId: wave.waveId,
        jobId: wave.jobId,
        status: wave.status,
        resultSha256: wave.resultSha256,
      })),
      combinedSha256: audit.combined?.sha256 ?? null,
    }));
    receipt.checks.promptFingerprintPersisted = true;

    const dispatches = readWaveDispatch(profile).filter((entry) => project.iterations.some((iteration) => iteration.campaignId === entry.campaignId));
    assert.equal(dispatches.length, 6);
    assert.deepEqual(
      dispatches.filter((entry) => entry.providerId !== STUB_PROVIDER_ID || entry.modelId !== STUB_MODEL_ID),
      [],
      "every wave used the selected fixture model",
    );
    receipt.observations.modelDispatches = dispatches;
    receipt.checks.actualAuditJobsUsedSelectedModel = true;
    receipt.checks.morningReportHasDurableCampaign = Boolean(finalCampaign.projects[0].iterations.length);

    panel = await openDirectorPanel(page);
    await panel.getByTestId("ai-director-report").getByText(finalCampaign.autopilotId).waitFor({ timeout: 15_000 });
    receipt.checks.morningReportRendersCampaign = true;

    await shutdown(appHandle);
    appHandle = null;
    const restarted = await openApp(profile, workspace);
    appHandle = { app: restarted.app, pid: restarted.pid };
    page = restarted.page;
    panel = await openDirectorPanel(page);
    await waitForDirectorInitialLoad(page);
    await panel.getByTestId("ai-director-report").getByText(finalCampaign.autopilotId).waitFor({ timeout: 60_000 });
    await panel.getByTestId("ai-director-campaign")
      .filter({ hasText: finalCampaign.projects[0].projectName })
      .getByText(finalCampaign.state, { exact: true })
      .waitFor({ timeout: 60_000 });
    receipt.checks.campaignSurvivesPackagedRestart = true;
    receipt.observations.pageErrorsAfterRestart = restarted.pageErrors;
    receipt.observations.consoleErrorsAfterRestart = restarted.consoleErrors;
    assert.deepEqual(restarted.pageErrors, [], "the restarted packaged renderer has no uncaught page errors");

    receipt.finishedAt = new Date().toISOString();
    receipt.pass = Object.values(receipt.checks).every(Boolean);
    assert.ok(receipt.pass);
  } catch (error) {
    receipt.error = error instanceof Error ? error.stack ?? error.message : String(error);
    receipt.pass = false;
    throw error;
  } finally {
    if (appHandle) await shutdown(appHandle);
    await new Promise((resolve) => stub.server.close(resolve));
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
    receipt.profileRetained = !process.argv.includes("--cleanup");
    if (process.argv.includes("--cleanup")) fs.rmSync(profile, { recursive: true, force: true });
  }
  console.log(`PASS T-597 packaged AI Director fixture acceptance -> ${receiptPath}`);
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
