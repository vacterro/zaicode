// T-661 packaged probe: a second instance's `--open-workspace` must be admitted
// by the running app on the shared profile, and the AI Director roster must list
// the admitted project. This is the exact boundary the ticket's blocker named:
// "Project B is not listed by the AI Director page within 60 s of
// `ZAICODE.exe --open-workspace <projectB>` on the same disposable profile".
//
//   node packages/desktop/scripts/probe-second-workspace-admission.cjs <ZAICODE.exe>
//     [--receipt FILE] [--keep]
//
// It launches the packaged app on workspace A with a loopback stub provider,
// starts a second instance that forwards workspace B through the single-instance
// handoff, and asserts that B becomes visible in the app and in the Director
// project list within the documented 60 s window. No paid calls and no operator
// profile are touched: both paths live under fresh temp directories.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  openApp,
  profileEnv,
  shutdown,
  startStubProvider,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const executablePath = path.resolve(
  positional[0] ?? path.join(__dirname, "../dist-director-handoff16-bound/win-unpacked/ZAICODE.exe"),
);
const receiptPath = option("--receipt") ??
  path.join(path.dirname(executablePath), "t661-second-workspace-admission.json");

async function waitForBodyText(page, text, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await page.evaluate((needle) => document.body.innerText.includes(needle), text)
      .catch(() => false);
    if (found) return true;
    await sleep(500);
  }
  return false;
}

async function main() {
  for (const key of ["ZCODE_SESSIONS_STORAGE_DIR", "ZCODE_SESSION_DB_PATH", "ZCODE_SESSION_DB", "ZCODE_INKWELL_DIR", "SAIPEN_HOME"]) {
    delete process.env[key];
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-admission-"));
  const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-admission-ws-"));
  const workspaceA = path.join(workspacesRoot, "ProjectAlpha");
  const workspaceB = path.join(workspacesRoot, "ProjectBeta");
  for (const dir of [workspaceA, workspaceB]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), "# admission probe workspace\n");
  }
  const stub = await startStubProvider({});
  writeStubProviderConfig(profile, stub.state.baseUrl);

  const receipt = {
    ticket: "T-661",
    scenario: "second-workspace-admission",
    classification: [
      "loopback provider; genuine packaged workspace admission",
      "NOT a paid model run and NOT the operator's profile",
    ],
    executablePath,
    executableSha256: crypto.createHash("sha256").update(fs.readFileSync(executablePath)).digest("hex"),
    profile,
    workspaceA,
    workspaceB,
    checks: {},
    observations: {},
    startedAt: new Date().toISOString(),
  };
  let handle = null;
  try {
    handle = await openApp(profile, workspaceA);
    receipt.checks.packagedAppOpened = true;
    const page = handle.page;

    const firstVisible = await waitForBodyText(page, "ProjectAlpha", 60_000);
    assert.ok(firstVisible, "the first workspace is visible before the second instance starts");
    receipt.checks.firstWorkspaceVisible = true;

    const forwardStarted = Date.now();
    let secondInstanceError = null;
    try {
      execFileSync(executablePath, ["--zaicode-quiet-windows", `--user-data-dir=${profile}`, "--open-workspace", workspaceB], {
        env: profileEnv(profile),
        timeout: 90_000,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (error) {
      // The forwarding instance may report a non-zero exit even after handing
      // off; the admission check below is the authority, not this exit code.
      secondInstanceError = String(error?.message ?? error).slice(0, 300);
    }
    receipt.observations.secondInstanceMs = Date.now() - forwardStarted;
    receipt.observations.secondInstanceError = secondInstanceError;

    const admittedAt = Date.now();
    const admitted = await waitForBodyText(page, "ProjectBeta", 60_000);
    receipt.observations.admittedVisibilityMs = Date.now() - admittedAt;
    assert.ok(admitted, "the forwarded workspace is admitted and visible inside 60 s");
    receipt.checks.admittedWorkspaceVisible = true;

    const nav = page.getByTestId("zaicode-sidebar-ai-director");
    if (await nav.count()) {
      await nav.click({ timeout: 30_000 }).catch(() => undefined);
    }
    const panel = page.getByTestId("ai-director-panel");
    await panel.waitFor({ state: "visible", timeout: 60_000 });
    const rosterAt = Date.now();
    const rosterText = page.getByTestId("ai-director-projects");
    const rosterLists = await rosterText
      .filter({ hasText: "ProjectBeta" })
      .first()
      .waitFor({ state: "visible", timeout: 60_000 })
      .then(() => true)
      .catch(() => false);
    receipt.observations.rosterVisibilityMs = Date.now() - rosterAt;
    assert.ok(rosterLists, "the AI Director project list includes the admitted workspace");
    receipt.checks.directorRosterListsAdmittedProject = true;

    assert.deepEqual(handle.pageErrors ?? [], [], "zero uncaught page errors");
    receipt.checks.zeroUncaughtPageErrors = true;
    receipt.pass = true;
  } catch (error) {
    receipt.pass = false;
    receipt.error = String(error?.stack ?? error).slice(0, 4000);
    process.exitCode = 1;
  } finally {
    if (handle) await shutdown(handle);
    stub.server.close();
    receipt.finishedAt = new Date().toISOString();
    receipt.durationMs = Date.parse(receipt.finishedAt) - Date.parse(receipt.startedAt);
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(JSON.stringify({ pass: receipt.pass, receiptPath, error: receipt.error ?? null }, null, 2));
    if (!process.argv.includes("--keep")) {
      fs.rmSync(profile, { recursive: true, force: true });
      fs.rmSync(workspacesRoot, { recursive: true, force: true });
    }
    if (!receipt.pass) process.exit(process.exitCode ?? 1);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}
