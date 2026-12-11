// Handoff 33 packaged acceptance: Director activation, per-project ON/OFF policy & restart durability.
//
//   node packages/desktop/scripts/verify-h33-director-policy.cjs [ZAICODE.exe] [--receipt FILE]
//
// Exercises the real packaged desktop on a throw-away profile with TWO workspaces
// (ProjectA + ProjectB) against a controlled local stub provider:
//   1. Registers both workspaces in the throw-away profile.
//   2. Opens AI DIRECTOR -> SETTINGS, enables BOTH ProjectA and ProjectB and starts the Director.
//   3. Verifies a durable Director campaign starts and persists truthful `directorLifecycle`
//      (never stuck in an uninitialized misleading WATCHING state).
//   4. Unchecks ProjectB directly in the AI DIRECTOR SETTINGS project checkbox:
//      - verifies Host immediately detaches ProjectB (state becomes OFF/removed from active campaign),
//      - verifies ProjectA remains actively supervised (LIVE ON),
//      - verifies no silent re-admission of ProjectB occurs.
//   5. Restarts the packaged app and verifies ProjectA stays ON and ProjectB stays OFF.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  STUB_MODEL_ID,
  STUB_PROVIDER_ID,
  openApp,
  readAutopilotCampaigns,
  shutdown,
  startStubProvider,
  waitFor,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
const positional = process.argv
  .slice(2)
  .filter((arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"));
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"),
);
const receiptPath =
  option("--receipt") ??
  path.join(path.dirname(path.dirname(executablePath)), "h33-director-policy-receipt.json");

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function openDirectorSettings(page) {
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
  const settingsTab = page.getByTestId("director-live-tab-settings");
  await settingsTab.waitFor({ state: "visible", timeout: 60_000 });
  await settingsTab.click({ timeout: 15_000 });
  await panel.waitFor({ state: "visible", timeout: 60_000 });
  return panel;
}

async function waitForDirectorLoad(page) {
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
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const asarPath = path.join(path.dirname(executablePath), "resources", "app.asar");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-h33-director-"));
  const projectA = path.join(profile, "H33ProjectA");
  const projectB = path.join(profile, "H33ProjectB");
  for (const [dir, label] of [
    [projectA, "Project A"],
    [projectB, "Project B"],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), `# ${label}\n`);
    fs.writeFileSync(path.join(dir, "index.js"), `export const name = "${label}";\n`);
  }

  const receipt = {
    schema: "zaicode-h33-director-policy/1",
    at: new Date().toISOString(),
    executablePath,
    executableSha256: sha256File(executablePath),
    asarSha256: fs.existsSync(asarPath) ? sha256File(asarPath) : null,
    fixtureOnly: true,
    checks: {},
    observations: {},
    errors: [],
  };

  const stub = await startStubProvider();
  writeStubProviderConfig(profile, stub.state.baseUrl);
  let appHandle = null;

  try {
    // 1. Register both workspaces in the profile.
    const first = await openApp(profile, projectA);
    appHandle = { app: first.app, pid: first.pid };
    await sleep(2_000);
    await shutdown(appHandle);
    appHandle = null;

    const second = await openApp(profile, projectB);
    appHandle = { app: second.app, pid: second.pid };
    let page = second.page;

    // 2. Open AI DIRECTOR SETTINGS, select model, ensure both ProjectA and ProjectB are checked, click Start.
    let panel = await openDirectorSettings(page);
    await waitForDirectorLoad(page);
    await panel.getByTestId("ai-director-model").selectOption(`${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`, { timeout: 30_000 });

    const rowA = panel.locator('[data-testid^="ai-director-project-row-"]').filter({ hasText: "H33ProjectA" }).first();
    const rowB = panel.locator('[data-testid^="ai-director-project-row-"]').filter({ hasText: "H33ProjectB" }).first();
    await rowA.waitFor({ state: "visible", timeout: 30_000 });
    await rowB.waitFor({ state: "visible", timeout: 30_000 });
    if (!(await rowA.locator('input[type="checkbox"]').isChecked())) {
      await rowA.locator('input[type="checkbox"]').click();
    }
    if (!(await rowB.locator('input[type="checkbox"]').isChecked())) {
      await rowB.locator('input[type="checkbox"]').click();
    }

    await panel.getByTestId("ai-director-start").click({ timeout: 15_000 });

    // 3. Verify durable campaign started with both projects and truthful directorLifecycle persisted.
    const started = await waitFor(
      profile,
      "durable H33 Director campaign with both projects",
      (campaigns) =>
        campaigns.some(
          (c) =>
            Array.isArray(c.projects) &&
            c.projects.some((p) => p.projectName === "H33ProjectA") &&
            c.projects.some((p) => p.projectName === "H33ProjectB"),
        ),
      90_000,
    );
    assert.ok(started.ok, "Director started durable campaign containing both projects");
    const campaign = started.campaigns.find(
      (c) =>
        c.projects.some((p) => p.projectName === "H33ProjectA") &&
        c.projects.some((p) => p.projectName === "H33ProjectB"),
    );
    assert.ok(campaign);
    receipt.observations.autopilotId = campaign.autopilotId;
    receipt.observations.initialLifecycles = campaign.projects.map((p) => ({
      projectName: p.projectName,
      state: p.state,
      directorLifecycle: p.directorLifecycle ?? null,
    }));
    assert.ok(
      campaign.projects.every((p) => p.directorLifecycle && typeof p.directorLifecycle.stage === "string"),
      "every project has explicit persisted directorLifecycle stage",
    );
    receipt.checks.truthfulLifecyclePersisted = true;

    // Wait for Settings UI to reflect LIVE ON badges.
    await page.waitForFunction(
      () => {
        const rows = [...document.querySelectorAll('[data-testid^="ai-director-project-row-"]')];
        const a = rows.find((r) => r.textContent?.includes("H33ProjectA"));
        const b = rows.find((r) => r.textContent?.includes("H33ProjectB"));
        return Boolean(
          a?.getAttribute("data-director-live") === "on" &&
            b?.getAttribute("data-director-live") === "on",
        );
      },
      null,
      { timeout: 30_000 },
    );
    receipt.checks.settingsShowsLiveOnBadges = true;

    // 4. Uncheck ProjectB directly in AI DIRECTOR SETTINGS -> Host must detach ProjectB immediately.
    await rowB.locator('input[type="checkbox"]').click({ timeout: 15_000 });
    const detached = await waitFor(
      profile,
      "Host detaches H33ProjectB while keeping H33ProjectA supervised",
      (campaigns) => {
        const active = campaigns.find((c) => c.autopilotId === campaign.autopilotId);
        if (!active) return false;
        const projA = active.projects.find((p) => p.projectName === "H33ProjectA");
        const projB = active.projects.find((p) => p.projectName === "H33ProjectB");
        const bDetached =
          !projB ||
          projB.state === "STOPPED" ||
          projB.directorLifecycle?.stage === "OFF";
        const aActive = Boolean(projA && projA.state !== "STOPPED" && projA.directorLifecycle?.stage !== "OFF");
        return bDetached && aActive;
      },
      45_000,
    );
    assert.ok(detached.ok, "Host detached H33ProjectB without disturbing H33ProjectA");
    receipt.checks.uncheckDetachesHostProject = true;

    // Verify UI badge for ProjectB switched to OFF while ProjectA stays LIVE ON.
    await page.waitForFunction(
      () => {
        const rows = [...document.querySelectorAll('[data-testid^="ai-director-project-row-"]')];
        const a = rows.find((r) => r.textContent?.includes("H33ProjectA"));
        const b = rows.find((r) => r.textContent?.includes("H33ProjectB"));
        return Boolean(
          a?.getAttribute("data-director-live") === "on" &&
            b?.getAttribute("data-director-live") === "off",
        );
      },
      null,
      { timeout: 30_000 },
    );
    receipt.checks.settingsUiReflectsImmediateOff = true;

    // 5. Restart packaged app and confirm ProjectB remains OFF and ProjectA remains supervised.
    await shutdown(appHandle);
    appHandle = null;
    const restarted = await openApp(profile, projectA);
    appHandle = { app: restarted.app, pid: restarted.pid };
    page = restarted.page;
    panel = await openDirectorSettings(page);
    await waitForDirectorLoad(page);
    await sleep(2_500);

    const afterRestartCampaigns = readAutopilotCampaigns(profile);
    const persisted = afterRestartCampaigns.find((c) => c.autopilotId === campaign.autopilotId);
    assert.ok(persisted, "campaign persisted across restart");
    const persistedB = persisted.projects.find((p) => p.projectName === "H33ProjectB");
    assert.ok(
      !persistedB || persistedB.state === "STOPPED" || persistedB.directorLifecycle?.stage === "OFF",
      "ProjectB stays OFF after restart",
    );
    const persistedA = persisted.projects.find((p) => p.projectName === "H33ProjectA");
    assert.ok(persistedA && persistedA.state !== "STOPPED", "ProjectA stays supervised after restart");
    receipt.observations.afterRestart = persisted.projects.map((p) => ({
      projectName: p.projectName,
      state: p.state,
      directorLifecycle: p.directorLifecycle ?? null,
    }));
    receipt.checks.restartPreservesPerProjectPolicy = true;
    assert.deepEqual(restarted.pageErrors, [], "zero uncaught renderer page errors after restart");
    receipt.checks.zeroPageErrors = true;

    receipt.ok = Object.values(receipt.checks).every(Boolean);
    assert.ok(receipt.ok);
  } catch (error) {
    receipt.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
    receipt.ok = false;
    throw error;
  } finally {
    if (appHandle) await shutdown(appHandle);
    await new Promise((resolve) => stub.server.close(resolve));
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
    if (!process.argv.includes("--keep")) {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  }
  console.log(`PASS H33 packaged Director policy & lifecycle -> ${receiptPath}`);
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
