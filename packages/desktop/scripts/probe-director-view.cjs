#!/usr/bin/env node
// TEMPORARY diagnostic probe #3 (live-Director consult): boot the packaged app
// with the controlled stub + live TokenRouter, enable the Director on the live
// model, send one executor turn, then dump the consult outcome and every
// related log line. Not part of the acceptance suite.
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { initWorkspace, installFixtureSaipen, startActualExecutorStub, writeDirectorProviderConfig } = require("./verify-director-actual-executor-e2e.cjs");
const {
  openApp,
  readAutopilotCampaigns,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");

const PROJECT_NAME = "ActualExecutorRepo";
const DIRECTOR_MODEL_OPTION = "TokenRouter/deepseek/deepseek-v4.1-flash-1017-free";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const apiKey = fs.readFileSync(path.join(os.tmpdir(), "tokenrouter.key"), "utf8").trim();
  assert.ok(apiKey, "probe needs the TokenRouter api key as argv[2]");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-probe3-"));
  const workspace = initWorkspace(profile);
  installFixtureSaipen(profile, workspace);
  const stub = await startActualExecutorStub({ workspace });
  writeStubProviderConfig(profile, stub.state.baseUrl);
  writeDirectorProviderConfig(profile, apiKey);
  console.log("probe3 profile:", profile);

  let appHandle = null;
  try {
    const app = await openApp(profile, workspace);
    appHandle = { app: app.app, pid: app.pid };
    const page = app.page;

    // Enable the Director on the LIVE model exactly as the driver does.
    const panel = page.getByTestId("ai-director-panel");
    const nav = page.getByTestId("zaicode-sidebar-ai-director");
    if (!(await panel.isVisible().catch(() => false))) {
      await nav.click({ timeout: 30_000 });
      await page.getByTestId("ai-director-panel").waitFor({ state: "visible", timeout: 60_000 });
    }
    const projectLabel = panel.locator("label", { hasText: PROJECT_NAME });
    const labelDeadline = Date.now() + 60_000;
    while (!(await projectLabel.count()) && Date.now() < labelDeadline) {
      const refresh = panel.getByTestId("ai-director-refresh");
      if (await refresh.count()) await refresh.click({ timeout: 5_000 }).catch(() => undefined);
      await sleep(1_500);
    }
    assert.ok(await projectLabel.count(), "project label found");
    const projectBox = projectLabel.locator('input[type="checkbox"]');
    if (!(await projectBox.isChecked())) await projectBox.check();
    const modelSelect = panel.getByTestId("ai-director-model");
    const options = await modelSelect.locator("option").allTextContents().catch(() => []);
    console.log("model select options (first 8):", JSON.stringify(options.slice(0, 8)));
    await modelSelect.selectOption(DIRECTOR_MODEL_OPTION, { timeout: 30_000 });
    console.log("selected:", DIRECTOR_MODEL_OPTION);
    await panel.getByTestId("ai-director-max-model-calls").fill("40");
    await panel.getByTestId("ai-director-start").click({ timeout: 30_000 });

    // Back to chat, send turn 0 through the stub executor.
    const toolbarNewTask = page.locator('button[aria-label="New task"]').first();
    await toolbarNewTask.click({ timeout: 15_000 });
    const composer = page.getByTestId("v4-composer-input").first();
    await composer.waitFor({ state: "visible", timeout: 60_000 });
    await composer.click();
    await composer.fill("Implement calc.js exporting add(a, b) and divide(a, b) so that calc.test.mjs passes. Report when done.");
    await page.keyboard.press("Enter");
    console.log("turn 0 sent");

    // Watch the consult for up to 6 minutes; poll fast so sup- events are
    // captured BEFORE the bounded directorEvents list evicts them.
    const deadline = Date.now() + 6 * 60_000;
    let lastOutcome = null;
    const seen = new Set();
    while (Date.now() < deadline) {
      const campaignsNow = readAutopilotCampaigns(profile);
      const cNow = campaignsNow.find((e) => e.directorConfig?.enabled);
      for (const e of cNow?.directorEvents ?? []) {
        if (!seen.has(e.id)) {
          seen.add(e.id);
          const ev = JSON.stringify(e.evidence ?? []);
          if (/sup-|provider|fallback|invalid/i.test(String(e.id) + ev)) {
            console.log("EVENT:", e.id, "|", ev.slice(0, 460));
          }
        }
      }
      await sleep(500);
      const campaigns = readAutopilotCampaigns(profile);
      const c = campaigns.find((e) => e.directorConfig?.enabled);
      if (!c) continue;
      const p = c.projects?.[0];
      const consult = p?.lastSupervisoryConsult;
      if (consult && consult.outcome !== lastOutcome) {
        lastOutcome = consult.outcome;
        console.log("consult:", JSON.stringify(consult));
        if (consult.outcome === "DECIDED" || consult.outcome === "FALLBACK") break;
      }
    }
    const campaigns = readAutopilotCampaigns(profile);
    const c = campaigns.find((e) => e.directorConfig?.enabled);
    const p = c?.projects?.[0];
    console.log("\n=== final state ===");
    console.log("project state:", p?.state ?? c?.state);
    console.log("supDecision:", p?.lastSupervisoryDecision ? {
      action: p.lastSupervisoryDecision.action,
      rationale: (p.lastSupervisoryDecision.rationale || "").slice(0, 200),
      model: p.lastSupervisoryDecision.modelIdentity,
      hostValidated: p.lastSupervisoryDecision.hostValidated,
      rejection: p.lastSupervisoryDecision.hostRejectionReason ?? null,
    } : null);
    console.log("consult:", JSON.stringify(p?.lastSupervisoryConsult ?? null));
    console.log("events:");
    for (const e of (c?.directorEvents ?? []).slice(-10))
      console.log(" -", (e.id || "").slice(0, 48), "|", (e.evidence || []).slice(0, 4).join(" ;; ").slice(0, 320));
    console.log("console errors:", JSON.stringify((app.consoleErrors ?? []).slice(0, 8)));
    console.log("page errors:", JSON.stringify((app.pageErrors ?? []).slice(0, 8)));
    const logDir = path.join(profile, ".zcode", "cli", "log");
    if (fs.existsSync(logDir)) {
      const logFile = fs.readdirSync(logDir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(logDir, f))[0];
      if (logFile) {
        const lines = fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean);
        const warns = lines.filter((l) => /"level":"(warn|error)"/.test(l));
        console.log("cli warn/error count:", warns.length);
        for (const w of warns.slice(-8)) console.log("  !", w.slice(0, 280));
      }
    }
  } finally {
    try {
      if (appHandle) await appHandle.app.close().catch(() => undefined);
    } catch {
      // ignore
    }
    stub.server.close();
    if (!process.argv.includes("--keep")) fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
