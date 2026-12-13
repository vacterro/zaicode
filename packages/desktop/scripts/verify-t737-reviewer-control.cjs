// T-737 packaged UI acceptance: the per-project REV control must toggle the
// independent Reviewer without touching AUTO or DIR, persist across a renderer
// reload and an application restart, and restore the last enabled mode.
//
//   node packages/desktop/scripts/verify-t737-reviewer-control.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--keep]
//
// Throw-away profile and workspace; no provider call is made. The audit policy
// file written by the Host is read directly, so a green toggle cannot hide a
// failed persistence write.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");
const { openZaicodeAutomation } = require("./zaicode-surface.cjs");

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
const outDir = option("--out") ?? path.dirname(path.dirname(executablePath));
const receiptPath = option("--receipt") ?? path.join(outDir, "t737-reviewer-control-receipt.json");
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

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

function profileEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t737 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_SESSIONS_STORAGE_DIR: path.join(profile, "sessions"),
    ZCODE_HOME: path.join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    ZCODE_ZAICODE_MODE: process.env.ZCODE_ZAICODE_MODE ?? "1",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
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
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, "--open-workspace", workspace, ...QUIET_LAUNCH_ARGS],
    env: profileEnv(profile),
    cwd: profile,
    timeout: 120_000,
  });
  installQuietWindows(app);
  const pid = app.process().pid;
  let page;
  const deadline = Date.now() + 120_000;
  while (!page && Date.now() < deadline) {
    page = app.windows().find((candidate) => candidate.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(400);
  }
  assert.ok(page, "the packaged app opens its main window");
  await page.waitForFunction(
    () => {
      const body = document.body.innerText.trim();
      return body.length > 100 && !body.includes("ZAICODE will open when preparation finishes");
    },
    null,
    { timeout: 120_000 },
  );
  return { app, page, pid };
}

async function waitForEnabled(page, selector, timeoutMs = 60_000) {
  await openZaicodeAutomation(page);
  const target = page.locator(selector).first();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await target.count()) > 0 && (await target.isEnabled().catch(() => false))) return target;
    await sleep(300);
  }
  throw new Error(`${selector} did not become enabled`);
}

function readReviewerSettings(profile) {
  const file = path.join(profile, ".zaicode", "v2", "zaicode-audits", "settings.json");
  if (!fs.existsSync(file)) return { file, data: null };
  try {
    return { file, data: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    return { file, data: null };
  }
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-t737-"));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const receipt = {
    ok: false,
    ticket: "T-737",
    generatedAt: new Date().toISOString(),
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    profile,
    workspace,
    checks: {},
    errors: [],
  };

  let app;
  let page;
  let pid;
  try {
    ({ app, page, pid } = await openApp(profile, workspace));
    receipt.mainPid = pid;

    const rev = await waitForEnabled(page, "[data-zaicode-reviewer-mode]");
    const auto = await waitForEnabled(page, "[data-zaicode-auto-scope]");
    receipt.checks.revInitialMode = await rev.getAttribute("data-zaicode-reviewer-mode");
    receipt.checks.revInitialScope = await rev.getAttribute("data-zaicode-reviewer-scope");
    receipt.checks.autoInitial = await auto.getAttribute("data-zaicode-auto-scope");

    // AUTO ON is the control plane REV must not touch.
    await auto.click();
    const autoOnDeadline = Date.now() + 20_000;
    let settings = readReviewerSettings(profile);
    while (Date.now() < autoOnDeadline && settings.data?.smartMode !== true) {
      await sleep(250);
      settings = readReviewerSettings(profile);
    }
    assert.equal(settings.data?.smartMode, true, "AUTO ON was persisted before the REV test");
    receipt.checks.autoOn = settings.data.smartMode;

    // REV AUTO -> OFF for THIS project.
    await rev.click();
    const offDeadline = Date.now() + 20_000;
    while (Date.now() < offDeadline) {
      settings = readReviewerSettings(profile);
      const policy = settings.data?.autoProjects?.[workspace];
      if ((await rev.getAttribute("data-zaicode-reviewer-mode")) === "off" && policy?.reviewerMode === "off") break;
      await sleep(250);
    }
    const projectPolicy = settings.data?.autoProjects?.[workspace];
    receipt.checks.settingsAfterOff = {
      smartMode: settings.data?.smartMode ?? null,
      reviewerMode: settings.data?.reviewerMode ?? null,
      projectReviewerMode: projectPolicy?.reviewerMode ?? null,
      projectAutoAudits: projectPolicy?.autoAudits ?? null,
    };
    assert.equal(await rev.getAttribute("data-zaicode-reviewer-mode"), "off", "the UI shows OFF");
    assert.equal(projectPolicy?.reviewerMode, "off", "the project override is durable");
    assert.equal(projectPolicy?.autoAudits, false, "the legacy admission mirror is off");
    assert.equal(settings.data?.smartMode, true, "REV OFF never turns AUTO off");

    // No Reviewer campaign or Director campaign was created by this policy.
    const campaignsDir = path.join(profile, ".zaicode", "v2", "zaicode-audits");
    const campaignFiles = fs.existsSync(campaignsDir)
      ? fs.readdirSync(campaignsDir).filter((name) => name !== "settings.json")
      : [];
    receipt.checks.auditCampaignEntriesAfterOff = campaignFiles;
    assert.deepEqual(campaignFiles, [], "REV OFF started no audit campaign");

    // Renderer reload keeps the selected mode (R11).
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
    await sleep(2_500);
    const revAfterReload = await waitForEnabled(page, "[data-zaicode-reviewer-mode]");
    assert.equal(
      await revAfterReload.getAttribute("data-zaicode-reviewer-mode"),
      "off",
      "a renderer reload keeps the project policy",
    );

    // Application restart keeps it too.
    await Promise.race([app.close().catch(() => undefined), sleep(10_000)]);
    killTree(pid);
    ({ app, page, pid } = await openApp(profile, workspace));
    receipt.checks.restartPid = pid;
    const revAfterRestart = await waitForEnabled(page, "[data-zaicode-reviewer-mode]");
    assert.equal(
      await revAfterRestart.getAttribute("data-zaicode-reviewer-mode"),
      "off",
      "an application restart keeps the project policy",
    );
    const settingsAfterRestart = readReviewerSettings(profile);
    assert.equal(settingsAfterRestart.data?.smartMode, true, "AUTO survived the restart");
    assert.equal(
      settingsAfterRestart.data?.autoProjects?.[workspace]?.reviewerMode,
      "off",
      "the project override survived the restart",
    );

    // Right-click panel: select ADVISORY explicitly.
    await revAfterRestart.click({ button: "right" });
    const panel = page.locator("[data-zaicode-reviewer-settings]").first();
    await panel.waitFor({ timeout: 10_000 });
    const advisory = panel.locator('[data-zaicode-pref-value="advisory"]').first();
    await advisory.click();
    const advisoryDeadline = Date.now() + 20_000;
    while (Date.now() < advisoryDeadline) {
      if (
        (await revAfterRestart.getAttribute("data-zaicode-reviewer-mode")) === "advisory" &&
        readReviewerSettings(profile).data?.autoProjects?.[workspace]?.reviewerMode === "advisory"
      ) break;
      await sleep(250);
    }
    assert.equal(
      await revAfterRestart.getAttribute("data-zaicode-reviewer-mode"),
      "advisory",
      "the panel selects ADVISORY",
    );

    // OFF from ADVISORY, then ON restores ADVISORY, not AUTO (R15).
    await page.keyboard.press("Escape").catch(() => undefined);
    await openZaicodeAutomation(page);
    await revAfterRestart.click();
    await sleep(400);
    assert.equal(
      await revAfterRestart.getAttribute("data-zaicode-reviewer-mode"),
      "off",
      "the compact control switches ADVISORY -> OFF",
    );
    await revAfterRestart.click();
    await sleep(400);
    assert.equal(
      await revAfterRestart.getAttribute("data-zaicode-reviewer-mode"),
      "advisory",
      "the compact control restores the last enabled mode",
    );

    const finalSettings = readReviewerSettings(profile);
    receipt.checks.settingsFinal = {
      smartMode: finalSettings.data?.smartMode ?? null,
      projectReviewerMode: finalSettings.data?.autoProjects?.[workspace]?.reviewerMode ?? null,
    };
    assert.equal(finalSettings.data?.smartMode, true, "AUTO stayed on through every REV action");

    receipt.ok = true;
  } catch (error) {
    receipt.errors.push(String(error?.stack ?? error).slice(0, 2_000));
    throw error;
  } finally {
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    if (app) await Promise.race([app.close().catch(() => undefined), sleep(10_000)]);
    killTree(pid);
    if (!keepProfile) {
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } catch (error) {
        receipt.checks.profileCleanupError = String(error?.message ?? error);
      }
    }
    console.log(`T-737 receipt: ${receiptPath}`);
  }
}

main().then(
  () => console.log("PASS T-737 packaged Reviewer control"),
  (error) => {
    console.error(`FAIL T-737 packaged Reviewer control: ${error?.message ?? error}`);
    process.exitCode = 1;
  },
);
