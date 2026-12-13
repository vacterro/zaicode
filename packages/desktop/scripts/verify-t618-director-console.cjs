// T-618 / T-619 / T-620 packaged acceptance -- REPLACED HARNESS (embedded Director).
//
// The previous version asserted that the Director opened as an auxiliary
// Electron window (`windowKind=director-live-console`). That is no longer the
// product: the Director is a built-in ZAICODE view (sidebar -> AI DIRECTOR) that
// renders the live console with the configuration page as its SETTINGS tab. A
// separate window is an optional extra, never the acceptance contract
// (FINAL-PRODUCT-ACCEPTANCE §15).
//
//   node packages/desktop/scripts/verify-t618-director-console.cjs [ZAICODE.exe] [--receipt FILE] [--cleanup]
//
// Proven here, against the shipped executable and a controlled loopback model
// fixture (never a real vendor account):
//   1. the AI DIRECTOR nav entry opens the built-in Director inside the main
//      window, and no second BrowserWindow appears at any point;
//   2. the pinned band (header/tabs/counters) stays fixed while one scroll
//      viewport moves, and every tab's last section is reachable;
//   3. 900x600, 1280x820 and maximized layouts keep the surface inside the
//      window with no horizontal overflow and a stable pinned-band height;
//   4. the surface paints with the app's own theme token (no hardcoded color);
//   5. Start on SETTINGS creates a durable campaign that dispatches all six
//      audit waves to the selected model, converges, and renders in the
//      dashboard, the LIVE lane and the report;
//   6. leaving the Director view and returning keeps the campaign and workspace
//      identity, and a packaged restart recovers the same campaign.
//
// The receipt carries the real campaign ids and model identities: a receipt
// reading "Campaigns: none / Models: unknown" fails this gate by design.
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
  readAutopilotCampaigns,
  readWaveDispatch,
  shutdown,
  startStubProvider,
  waitFor,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");
const { openZaicodeDirector, readZaicodeInEnglish, showReportedCampaign, zaicodeSidebarEntry } = require("./zaicode-surface.cjs");

function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"),
);
const receiptPath = option("--receipt") ?? path.join(path.dirname(executablePath), "t618-director-console-receipt.json");

const PROMPT = "T-620 embedded Director acceptance: audit this project and report verified defects with evidence.";
const TABS = ["LIVE", "PROJECTS", "HANDOFFS", "AUDITS", "TOOLS", "CONVERSATIONS", "INSTRUCTIONS", "EVIDENCE", "HISTORY", "SETTINGS"];
// Every tab's own marker, so a tab that renders nothing is a failure rather
// than a silent pass.
const TAB_MARKERS = {
  LIVE: { testid: "director-live-stream-panel" },
  PROJECTS: { text: "LIVE LANES" },
  HANDOFFS: { testid: "director-live-handoffs" },
  AUDITS: { testid: "director-live-audits" },
  TOOLS: { testid: "director-live-tools" },
  CONVERSATIONS: { testid: "director-live-conversations" },
  INSTRUCTIONS: { testid: "director-live-instructions" },
  EVIDENCE: { testid: "director-live-evidence" },
  HISTORY: { testid: "director-live-history" },
  SETTINGS: { testid: "ai-director-panel" },
};

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function openTestWorkspace(profile) {
  const workspace = path.join(profile, PROJECT_NAME);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# T-620 disposable embedded Director project\n");
  fs.writeFileSync(path.join(workspace, "index.js"), "export const embeddedDirectorFixture = true;\n");
  return workspace;
}

async function openDirectorView(page) {
  const consoleRoot = page.getByTestId("director-live-console");
  if ((await consoleRoot.count()) && (await consoleRoot.isVisible().catch(() => false))) return consoleRoot;
  await openZaicodeDirector(page);
  await consoleRoot.waitFor({ state: "visible", timeout: 60_000 });
  return consoleRoot;
}

async function waitForConsoleLoad(page) {
  await page.waitForFunction(
    () => {
      const refresh = document.querySelector('[data-testid="director-live-refresh"]');
      const counters = document.querySelector('[data-testid="director-live-counters"]');
      return refresh instanceof HTMLButtonElement && !refresh.disabled && Boolean(counters?.textContent?.trim());
    },
    null,
    { timeout: 90_000 },
  );
}

async function selectTab(page, name) {
  // A transient notification card (20 s router.ready default) can cover the
  // top-right tab strip. Dismiss the cards, then assert the Director surface.
  const closers = page.locator("[data-zaicode-toast-close]");
  const closerCount = await closers.count();
  for (let index = 0; index < closerCount; index += 1) {
    await closers.nth(index).click({ timeout: 2_000 }).catch(() => undefined);
  }
  const button = page.getByTestId(`director-live-tab-${name.toLowerCase()}`);
  await button.waitFor({ state: "visible", timeout: 30_000 });
  await button.click({ timeout: 15_000 });
  const spec = TAB_MARKERS[name];
  const marker = spec.testid
    ? page.getByTestId(spec.testid)
    : page.getByTestId("director-live-scroll").getByText(spec.text, { exact: false });
  await marker.first().waitFor({ state: "visible", timeout: 45_000 });
  await page.waitForFunction(
    () => {
      const scroll = document.querySelector('[data-testid="director-live-scroll"]');
      return Boolean(scroll && scroll.textContent && scroll.textContent.trim().length > 0);
    },
    null,
    { timeout: 45_000 },
  );
  return marker;
}

async function measureLayout(page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="director-live-console"]');
    const fixed = document.querySelector('[data-testid="director-live-fixed"]');
    const scroll = document.querySelector('[data-testid="director-live-scroll"]');
    if (!root || !fixed || !scroll) throw new Error("embedded Director surface is incomplete");
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height), top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
    };
    const fixedBox = box(fixed);
    const scrollBox = box(scroll);
    const overflow = { x: root.scrollWidth - root.clientWidth, y: root.scrollHeight - root.clientHeight };
    scroll.scrollTop = 0;
    const scrollable = scroll.scrollHeight > scroll.clientHeight + 1;
    scroll.scrollTop = scroll.scrollHeight;
    const scrolled = Math.round(scroll.scrollTop);
    const last = scroll.lastElementChild;
    const lastReachable = !last || last.getBoundingClientRect().bottom <= scroll.getBoundingClientRect().bottom + 2;
    scroll.scrollTop = 0;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      root: box(root),
      fixedBand: fixedBox,
      scrollViewport: scrollBox,
      horizontalOverflow: overflow.x,
      bandOverlapsViewport: fixedBox.bottom > scrollBox.top + 1,
      scrollable,
      scrolledToLastSection: scrolled,
      lastSectionReachable: lastReachable,
    };
  });
}

async function measureTheme(page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="director-live-console"]');
    const probe = document.createElement("div");
    probe.className = "bg-background text-foreground";
    probe.style.cssText = "position:fixed;left:-2000px;top:0;width:4px;height:4px";
    document.body.appendChild(probe);
    const probeStyle = getComputedStyle(probe);
    const rootStyle = getComputedStyle(root);
    const tokenBackground = probeStyle.backgroundColor;
    const tokenColor = probeStyle.color;
    const surfaceBackground = rootStyle.backgroundColor;
    const surfaceColor = rootStyle.color;
    probe.remove();

    const parse = (value) => {
      const match = /rgba?\(([^)]+)\)/u.exec(value ?? "");
      if (!match) return null;
      const parts = match[1].split(/[,/\s]+/u).filter(Boolean).map(Number);
      return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
    };
    const luminance = ({ r, g, b }) => {
      const channel = [r, g, b].map((value) => {
        const scaled = value / 255;
        return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channel[0] + 0.7152 * channel[1] + 0.0722 * channel[2];
    };
    const background = parse(surfaceBackground) ?? parse(tokenBackground);
    const foreground = parse(surfaceColor) ?? parse(tokenColor);
    const contrast = background && foreground
      ? (Math.max(luminance(background), luminance(foreground)) + 0.05) /
        (Math.min(luminance(background), luminance(foreground)) + 0.05)
      : 0;
    return {
      themeClass: document.documentElement.className,
      surfaceBackground,
      tokenBackground,
      surfaceColor,
      matchesThemeToken: surfaceBackground === tokenBackground,
      contrast: Number(contrast.toFixed(2)),
    };
  });
}

async function resizeWindow(app, size) {
  await app.evaluate(async ({ BrowserWindow }, bounds) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    window.setContentSize(bounds.width, bounds.height);
  }, size);
  await new Promise((resolve) => setTimeout(resolve, 700));
}

async function maximizeWindow(app) {
  await app.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) window.maximize();
  });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

async function assertSingleWindow(app, checks, label) {
  const open = app.windows().filter((window) => !window.isClosed());
  const urls = open.map((window) => {
    try {
      return window.url();
    } catch {
      return "unknown";
    }
  });
  assert.equal(open.length, 1, `${label}: expected only the main window, got ${open.length}: ${urls.join(", ")}`);
  assert.deepEqual(urls.filter((url) => url.includes("windowKind=")), [], `${label}: the embedded Director must not create an auxiliary window`);
  checks[`singleWindow:${label}`] = true;
}

function assertLayout(bucket, layout, label) {
  assert.equal(layout.horizontalOverflow <= 2, true, `${label}: Director surface overflows horizontally by ${layout.horizontalOverflow}px`);
  assert.equal(layout.bandOverlapsViewport, false, `${label}: the pinned band overlaps the scroll viewport`);
  assert.ok(layout.root.width <= layout.viewport.width + 2, `${label}: Director surface is wider than the window`);
  assert.equal(layout.lastSectionReachable, true, `${label}: the last section of the tab is not reachable by scrolling`);
  if (layout.scrollable) assert.ok(layout.scrolledToLastSection > 0, `${label}: scrollable tab did not scroll`);
  bucket[label] = layout;
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const resources = path.join(path.dirname(executablePath), "resources");
  const asarPath = path.join(resources, "app.asar");
  const buildMetaPath = path.join(resources, "build-meta.json");
  assert.ok(fs.existsSync(asarPath), `packaged renderer archive exists: ${asarPath}`);
  assert.ok(fs.existsSync(buildMetaPath), `packaged build identity exists: ${buildMetaPath}`);

  const profileBase = os.tmpdir();
  fs.mkdirSync(profileBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(profileBase, "zaicode-t620-embedded-"));
  const workspace = openTestWorkspace(profile);
  const stub = await startStubProvider();
  const receipt = {
    schema: "zaicode-director-embedded/1",
    ticket: "T-620",
    replaces: "zaicode-t618-director-console/2 (auxiliary-window expectation retired by FINAL-PRODUCT-ACCEPTANCE §15)",
    scope: "packaged embedded AI Director: nav, pinned band, tabs, viewports, theme, campaign, events, session identity, restart",
    providerClass: "controlled loopback OpenAI-compatible fixture; not a real vendor account",
    executablePath,
    executableSha256: sha256File(executablePath),
    appAsarSha256: sha256File(asarPath),
    buildMeta: JSON.parse(fs.readFileSync(buildMetaPath, "utf8")),
    profile,
    workspace,
    fixture: { baseUrl: stub.state.baseUrl, configFile: writeStubProviderConfig(profile, stub.state.baseUrl) },
    viewports: {},
    tabs: {},
    checks: {},
    observations: { campaigns: [], models: [], handoffs: [] },
    limits: [
      "The controlled fixture emits no findings, so executor delivery, executor response and independent re-audit are not exercised by this packaged scenario.",
      "This run does not establish access to, or the quality of, an external paid model account (LIVE_MODEL_VERIFIED stays false).",
      "The optional Director Live Console window is deliberately out of scope: the built-in view must work without it.",
    ],
  };

  let handle = null;
  try {
    const opened = await openApp(profile, workspace);
    handle = { app: opened.app, pid: opened.pid };
    receipt.pageErrors = opened.pageErrors;
    receipt.consoleErrors = opened.consoleErrors;
    const page = opened.page;

    await assertSingleWindow(opened.app, receipt.checks, "startup");
    await readZaicodeInEnglish(page);
    await openDirectorView(page);
    await waitForConsoleLoad(page);
    receipt.checks.embeddedViewOpens = true;
    await assertSingleWindow(opened.app, receipt.checks, "afterNav");

    // §15: every tab reachable, pinned band stable, last section reachable.
    await resizeWindow(opened.app, { width: 1280, height: 820 });
    let bandHeight = null;
    for (const name of TABS) {
      await selectTab(page, name);
      const layout = await measureLayout(page);
      assertLayout(receipt.tabs, layout, name);
      assert.equal(layout.bandOverlapsViewport, false, `${name}: pinned band must not overlap the scrolling viewport`);
      if (bandHeight === null) bandHeight = layout.fixedBand.height;
      else assert.ok(Math.abs(layout.fixedBand.height - bandHeight) <= 2, `${name}: pinned band height moved (${layout.fixedBand.height} vs ${bandHeight})`);
      receipt.tabs[name].marker = TAB_MARKERS[name].testid ?? TAB_MARKERS[name].text;
    }
    receipt.observations.pinnedBandHeight = bandHeight;
    receipt.checks.everyTabRendersAndScrolls = true;
    receipt.checks.pinnedBandStable = true;

    // §15 minimum viewports, measured on the primary and the settings surface.
    await selectTab(page, "LIVE");
    for (const [label, size] of [["900x600", { width: 900, height: 600 }], ["1280x820", { width: 1280, height: 820 }]]) {
      await resizeWindow(opened.app, size);
      assertLayout(receipt.viewports, await measureLayout(page), `${label}:LIVE`);
    }
    await maximizeWindow(opened.app);
    assertLayout(receipt.viewports, await measureLayout(page), "maximized:LIVE");
    await selectTab(page, "SETTINGS");
    assertLayout(receipt.viewports, await measureLayout(page), "maximized:SETTINGS");
    await assertSingleWindow(opened.app, receipt.checks, "afterResize");

    const theme = await measureTheme(page);
    assert.equal(theme.matchesThemeToken, true, `the Director must paint with the app theme token; surface=${theme.surfaceBackground} token=${theme.tokenBackground}`);
    assert.ok(theme.contrast >= 4.5, `Director text contrast must stay readable; got ${theme.contrast}`);
    receipt.observations.theme = theme;
    receipt.checks.themeParity = true;

    // §15 real campaign, started through the embedded SETTINGS tab.
    const settings = page.getByTestId("ai-director-panel");
    await settings.getByTestId("ai-director-model").selectOption(`${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`, { timeout: 30_000 });
    // The custom-policy textarea appears only after the "Custom instructions"
    // toggle is pressed. Select by test id: the label is localized, so a
    // machine locale (et-EE here) must not hide the control from acceptance.
    await settings.getByTestId("ai-director-custom-policy").click();
    await settings.getByTestId("ai-director-custom-prompt").fill(PROMPT);
    await settings.getByTestId("ai-director-start").click({ timeout: 15_000 });

    const started = await waitFor(
      profile,
      "an embedded Director campaign",
      (campaigns) => campaigns.some((campaign) => campaign.directorConfig?.policy?.text === PROMPT),
      90_000,
    );
    assert.ok(started.ok, "Start in the embedded view created a durable campaign");
    const campaign = started.campaigns.find((entry) => entry.directorConfig?.policy?.text === PROMPT);
    assert.ok(campaign, "the created campaign is readable from the durable store");
    assert.equal(campaign.directorConfig.modelId, `${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`);
    receipt.checks.startCreatesDurableCampaign = true;

    const converged = await waitFor(
      profile,
      "the embedded Director campaign to converge",
      (campaigns) => campaigns.some((entry) =>
        entry.autopilotId === campaign.autopilotId && (entry.state === "CLEAN_VERIFIED" || entry.state === "BLOCKED"),
      ),
      6 * 60_000,
    );
    assert.ok(converged.ok, "the embedded Director reaches a terminal campaign state");
    const finalCampaign = converged.campaigns.find((entry) => entry.autopilotId === campaign.autopilotId);
    assert.equal(finalCampaign.state, "CLEAN_VERIFIED", `expected CLEAN_VERIFIED; actual ${finalCampaign.state}`);
    const project = finalCampaign.projects[0];
    assert.equal(project.iterations.filter((iteration) => iteration.outcome === "clean").length, 2);
    assert.equal(new Set(project.iterations.map((iteration) => iteration.sourceIdentity)).size, 1);
    receipt.checks.campaignConvergesWithTwoCleanRuns = true;

    const dispatches = readWaveDispatch(profile).filter((entry) => project.iterations.some((iteration) => iteration.campaignId === entry.campaignId));
    assert.equal(dispatches.length, 6, `expected six dispatched audit waves, got ${dispatches.length}`);
    assert.deepEqual(
      dispatches.filter((entry) => entry.providerId !== STUB_PROVIDER_ID || entry.modelId !== STUB_MODEL_ID),
      [],
      "every dispatched wave used the model selected in the embedded view",
    );
    receipt.checks.queueDispatchUsedSelectedModel = true;
    receipt.observations.modelDispatches = dispatches.map((entry) => ({
      campaignId: entry.campaignId,
      providerId: entry.providerId,
      modelId: entry.modelId,
      status: entry.status,
    }));

    await selectTab(page, "SETTINGS");
    await showReportedCampaign(page, finalCampaign.autopilotId);
    const card = page.getByTestId("ai-director-campaign").filter({ hasText: PROJECT_NAME }).first();
    await card.waitFor({ timeout: 30_000 });
    const cardText = await card.innerText();
    assert.ok(cardText.includes(`${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`), `campaign card must name the model; got: ${cardText}`);
    assert.ok(cardText.includes(finalCampaign.state), `campaign card must show ${finalCampaign.state}; got: ${cardText}`);
    const eventCount = await page.getByTestId("ai-director-event").count();
    assert.ok(eventCount >= 2, `expected at least two persisted iteration events, got ${eventCount}`);
    receipt.checks.campaignAndModelRendered = true;
    receipt.checks.liveEventsRendered = eventCount;
    receipt.observations.campaignCard = cardText.slice(0, 400);
    receipt.observations.eventCount = eventCount;

    await selectTab(page, "LIVE");
    const laneText = await page.getByTestId("director-live-console").innerText();
    assert.ok(laneText.includes(PROJECT_NAME), "the LIVE lane shows the audited project");
    receipt.checks.liveLaneShowsCampaign = true;

    await selectTab(page, "HANDOFFS");
    const handoffCards = await page.getByTestId("director-handoff-card").count();
    const handoffDir = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", finalCampaign.autopilotId, "handoffs");
    const handoffFiles = fs.existsSync(handoffDir) ? fs.readdirSync(handoffDir).filter((name) => name.endsWith(".json")) : [];
    receipt.observations.handoffs = handoffFiles;
    receipt.observations.handoffCards = handoffCards;
    receipt.observations.latestHandoffId = finalCampaign.projects[0].latestHandoffId ?? null;

    await selectTab(page, "HISTORY");
    const historyEntries = await page.getByTestId("director-history-entry").count();
    receipt.observations.historyEntries = historyEntries;

    // Session identity: leave the Director view, come back, same campaign.
    await (await zaicodeSidebarEntry(page, "zaicode-sidebar-open")).click({ timeout: 15_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await openDirectorView(page);
    await waitForConsoleLoad(page);
    await selectTab(page, "SETTINGS");
    await showReportedCampaign(page, finalCampaign.autopilotId);
    receipt.checks.sessionIdentityPreserved = true;
    await assertSingleWindow(opened.app, receipt.checks, "afterSessionRoundTrip");

    receipt.observations.campaigns = readAutopilotCampaigns(profile).map((entry) => ({
      autopilotId: entry.autopilotId,
      state: entry.state,
      modelId: entry.directorConfig?.modelId ?? null,
      projects: entry.projects.map((item) => ({ projectName: item.projectName, workspacePath: item.workspacePath })),
    }));
    receipt.observations.models = [`${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`];
    assert.ok(receipt.observations.campaigns.length > 0, "the receipt must not report 'Campaigns: none'");

    await shutdown(handle);
    handle = null;
    const restarted = await openApp(profile, workspace);
    handle = { app: restarted.app, pid: restarted.pid };
    await openDirectorView(restarted.page);
    await waitForConsoleLoad(restarted.page);
    await selectTab(restarted.page, "SETTINGS");
    await showReportedCampaign(restarted.page, finalCampaign.autopilotId);
    await restarted.page.getByTestId("ai-director-campaign")
      .filter({ hasText: PROJECT_NAME })
      .getByText(finalCampaign.state, { exact: true })
      .waitFor({ timeout: 90_000 });
    receipt.checks.campaignSurvivesPackagedRestart = true;
    assert.deepEqual(restarted.pageErrors, [], "the restarted packaged renderer has no uncaught page errors");
    receipt.observations.pageErrorsAfterRestart = restarted.pageErrors;

    receipt.finishedAt = new Date().toISOString();
    receipt.pass = Object.values(receipt.checks).every((value) => value !== false && value !== 0);
    assert.ok(receipt.pass, `every embedded Director check must pass: ${JSON.stringify(receipt.checks)}`);
    const serialized = JSON.stringify(receipt);
    assert.equal(/Campaigns: none/u.test(serialized), false, "the receipt must never report 'Campaigns: none'");
    assert.equal(/Models: unknown/u.test(serialized), false, "the receipt must never report 'Models: unknown'");
  } catch (error) {
    receipt.error = error instanceof Error ? error.stack ?? error.message : String(error);
    receipt.pass = false;
    // What was on screen says more than the timeout does.
    const page = handle?.app.windows().find((win) => !win.isClosed() && win.url().includes("/out/renderer/"));
    receipt.screenshot = receiptPath.replace(/(\.json)?$/, "-failed.png");
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    await page?.screenshot({ path: receipt.screenshot, timeout: 10_000 }).catch(() => undefined);
    throw error;
  } finally {
    if (handle) await shutdown(handle);
    await new Promise((resolve) => stub.server.close(resolve));
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
    if (process.argv.includes("--cleanup")) fs.rmSync(profile, { recursive: true, force: true });
  }
  console.log(`PASS packaged embedded AI Director: nav, tabs, layout, theme, campaign, events, session identity, restart -> ${receiptPath}`);
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
