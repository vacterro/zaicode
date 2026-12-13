// Cold restart via --open-workspace: open the stored conversation workspace,
// pick the stored task, and assert the initial snapshot replays clean.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const profile = process.argv[2];
const title = process.argv[3] ?? "t509 R: cold restart";
const workspace = path.join(profile, ".zaicode", "workspace", "default");
const executablePath = path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe");
const out = path.resolve(__dirname, "../.t509-acceptance");

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {}
}

(async () => {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t509 open ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    ZCODE_ZAICODE_MODE: "1",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
    ZCODE_DESKTOP_SKIP_MACHINE_STATE: "1",
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, `--open-workspace=${workspace}`, ...QUIET_LAUNCH_ARGS],
    cwd: profile,
    env,
    timeout: 90_000,
  });
  const requiet = installQuietWindows(app);
  const pid = app.process().pid;
  const report = { profile, title, workspace };
  try {
    let page;
    for (let i = 0; i < 120; i++) {
      page = app.windows().find((p) => p.url().includes("/out/renderer/index.html"));
      if (page) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    await page.locator('[data-workspace-shell="true"]').waitFor({ timeout: 60_000 });
    await page.setViewportSize({ width: 1400, height: 1000 });
    await requiet();
    await page.waitForTimeout(6000);
    const list = page.locator('[data-testid="task-list"]');
    report.taskListText = (await list.innerText().catch(() => "")).slice(0, 600);
    const task = list.getByText(new RegExp(title, "i")).first();
    report.taskRows = await list.getByText(new RegExp(title, "i")).count();
    if (report.taskRows) {
      await task.click().catch(() => {});
      await page.waitForTimeout(5000);
    }
    await page
      .waitForFunction((needle) => document.body.innerText.includes(needle), title, { timeout: 30_000 })
      .catch(() => {});
    const body = await page.evaluate(() => document.body.innerText);
    report.replayed = body.includes(title);
    report.sawPartial = body.includes("partial answer");
    report.schemaFault = /frameAssemblyInvalidPayload|unrecognized_keys|schemaIssue/i.test(body);
    report.body = body.slice(-2200);
    await page.screenshot({ path: path.join(out, `cold-open-${path.basename(profile)}.png`) });
  } finally {
    try { await app.close(); } catch {}
    killTree(pid);
  }
  fs.writeFileSync(path.join(out, `cold-open-${path.basename(profile)}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ taskRows: report.taskRows, taskListText: report.taskListText, replayed: report.replayed, sawPartial: report.sawPartial, schemaFault: report.schemaFault }, null, 2));
})();
