// FREE on a fresh machine: the zero-setup gate (T-134, updated for T51/T62).
//
//   node packages/desktop/scripts/verify-zaicode-free.cjs [ZAICODE.exe] [--out DIR] [--prompt TEXT] [--router-package DIR]
//
// Starts the PACKAGED app the way a first install does -- a throw-away profile
// whose home, APPDATA and LOCALAPPDATA are empty folders, so there is no 9router
// of the operator's, no provider, no key and no login -- and passes only when:
//   1. ZAICODE starts its own router (isolated mode) and creates no pool combos
//      (T51 retired the pools and the first-token probe),
//   2. the no-execution-routes banner offers the anonymous free model choice;
//      the explicit pick adds only that model to SAIRoute and makes the draft ready,
//   3. a task typed into the composer gets a real answer from the chosen model.
// It never touches the operator's profile, router or running ZAICODE: every
// path is inside the throw-away profile and only the process tree it started
// is stopped. The free providers are real internet services, so a FAIL can be
// the network or a provider's day; the report says which step stopped.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const positional = process.argv.slice(2).filter((arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"));
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const outDir = option("--out");
const prompt = option("--prompt") ?? "Reply with one short sentence that contains the word PONG.";
const routerPackage = option("--router-package");
const tempBase = os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-free-"));
const project = path.join(profile, "first-project");
if (outDir) fs.mkdirSync(outDir, { recursive: true });

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // already gone
  }
}

async function shot(page, name) {
  if (outDir && page) await page.screenshot({ path: path.join(outDir, name) }).catch(() => undefined);
}

function getJson(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, data: body ? JSON.parse(body) : null }); }
        catch { resolve({ status: res.statusCode, data: null, body }); }
      });
    });
    req.on("error", reject);
    req.setTimeout(15_000, () => req.destroy(new Error("timeout")));
  });
}

// 9router's own CLI token, same derivation as zaicodeRouterTransport (main only).
async function routerCombos(host) {
  const machine = fs.readFileSync(path.join(host.dataDir, "machine-id"), "utf8").trim();
  const secret = fs.readFileSync(path.join(host.dataDir, "auth", "cli-secret"), "utf8").trim();
  const token = createHash("sha256").update(machine + "9r-cli-auth" + secret).digest("hex").slice(0, 16);
  const res = await getJson(`${host.url}/api/combos`, { "x-9r-cli-token": token });
  assert.equal(res.status, 200, `combos answered ${res.status}`);
  return Array.isArray(res.data?.combos) ? res.data.combos : [];
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const roaming = path.join(profile, "AppData", "Roaming");
  const local = path.join(profile, "AppData", "Local");
  for (const dir of [roaming, local, project]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), "# first project\n");
  const env = {
    ...process.env,
    // A machine that has never seen ZAICODE, 9router, Claude or Codex.
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE free ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    ZCODE_ZAICODE_MODE: "1",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
  };
  delete env.TZ;
  delete env.SAIMAIL_WORKSPACE;
  // Whatever this machine's own agents export (a Claude / Codex login home, API keys) does not exist on a fresh one.
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) delete env[key];
  }
  delete env.ZAICODE_INSTALL_ROOT;
  if (routerPackage) env.ZAICODE_ROUTER_PACKAGE = path.resolve(routerPackage);
  else delete env.ZAICODE_ROUTER_PACKAGE;

  const steps = {};
  const started = Date.now();
  const pageErrors = [];
  let app;
  let child = null;
  let pid = 0;
  let page;
  try {
    app = await _electron.launch({
      executablePath,
      args: [`--user-data-dir=${profile}`, ...QUIET_LAUNCH_ARGS],
      env,
      timeout: 90_000,
    });
    installQuietWindows(app);
    child = app.process();
    pid = child.pid;
    // The folder picker answers with the throw-away project (a real person picks one in the dialog).
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      dialog.showOpenDialogSync = () => [folder];
    }, project);
    const deadline = Date.now() + 60_000;
    while (!page && Date.now() < deadline) {
      page = app.windows().find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
      if (!page) await sleep(500);
    }
    assert.ok(page, "the app opens its main window");
    page.on("pageerror", (error) => pageErrors.push(String(error?.message ?? error).slice(0, 300)));
    await page.waitForSelector('[data-workspace-shell="true"]', { timeout: 120_000 });
    steps.shell = Math.round((Date.now() - started) / 1000);

    // 1. The main process's zero-setup chain, as the renderer's own call sees it.
    //    T51 retired the first-token probe and the pool combos; the router chain
    //    itself answers ok and creates no combos.
    const bootstrap = await page.evaluate(async () => {
      const bridge = window.zcode;
      for (let attempt = 0; attempt < 90; attempt++) {
        const result = await bridge.bootstrapZaicodeRouter({ needKey: true }).catch((error) => ({ ok: false, steps: [{ id: "call", status: "failed", detail: String(error) }] }));
        if (result?.ok) return result;
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (attempt === 89) return result;
      }
      return null;
    });
    steps.router = { mode: bootstrap?.host?.mode, url: bootstrap?.host?.url, package: bootstrap?.host?.packageDir };
    assert.equal(bootstrap?.host?.mode, "isolated", `a fresh machine gets ZAICODE's own router (got ${bootstrap?.host?.mode})`);
    assert.equal(bootstrap?.ok, true, `router bootstrap ok: ${JSON.stringify(bootstrap?.steps)}`);
    assert.equal(bootstrap?.firstToken ?? null, null, "T51 retired the first-token probe");
    steps.routerReady = Math.round((Date.now() - started) / 1000);
    const host = await page.evaluate(() => window.zcode.getZaicodeRouterHost());
    assert.deepEqual(await routerCombos(host), [], "a fresh machine creates no pool combos");

    // 2. First use: the no-execution-routes banner offers the anonymous free model
    //    choice; an explicit pick adds only that model and makes the draft ready.
    await page.waitForSelector('[data-testid="chat-error-banner"][data-error-code="model_config_missing"]', { timeout: 120_000 });
    await page.waitForSelector('[data-testid="zaicode-free-model-choice"]', { timeout: 180_000 });
    const options = await page.locator('[data-testid="zaicode-free-model-choice"] option').evaluateAll((nodes) =>
      nodes.filter((node) => !node.disabled).map((node) => ({ value: node.value, label: node.textContent })));
    steps.options = options.length;
    steps.optionsSample = options.slice(0, 5).map((entry) => entry.value);
    assert.ok(options.length > 0, "the free model choice offers anonymous models");
    const chosen = options.find((entry) => entry.value === "kilo/kilo-auto/free")
      ?? options.find((entry) => entry.value.startsWith("kilo/") && /:free$|\/free$/.test(entry.value))
      ?? options.find((entry) => /-free\b/.test(entry.value))
      ?? options[0];
    steps.chosen = chosen.value;
    await shot(page, "free-0-choice.png");
    await page.selectOption('[data-testid="zaicode-free-model-choice"]', chosen.value);
    await page.waitForSelector('[data-testid="chat-error-banner"][data-error-code="model_config_missing"]', { state: "detached", timeout: 90_000 });
    steps.appReady = Math.round((Date.now() - started) / 1000);
    assert.deepEqual(await routerCombos(host), [], "the explicit choice creates no pool combos");

    // 3. First use as a new person does it: pick the throw-away project in the
    //    composer's workspace menu, write, Enter (locale-independent test id).
    await shot(page, "free-1-ready.png");
    const INPUT = '[data-testid="v4-composer-input"], [data-testid="chat-input"]';
    await page.locator('[data-testid="composer-workspace-trigger"]').click({ timeout: 15_000 });
    await page.locator('[role="menuitem"]').first().click({ timeout: 15_000 });
    await sleep(3000);
    await shot(page, "free-1b-composer.png");
    const input = page.locator(INPUT).first();
    await input.waitFor({ timeout: 60_000 });
    await input.click();
    await page.keyboard.type(prompt, { delay: 5 });
    await page.keyboard.press("Enter");
    steps.sentAt = Math.round((Date.now() - started) / 1000);
    const answered = await page
      .waitForFunction(
        // The answer: PONG anywhere on screen once every copy of the question itself is taken out.
        (asked) => document.body.innerText.split(asked).join(" ").split(asked.replace(/\.$/, "")).join(" ").includes("PONG"),
        prompt,
        { timeout: 240_000 },
      )
      .then(() => true)
      .catch(() => false);
    await shot(page, "free-2-answer.png");
    assert.ok(answered, "the chosen free model answered the first task in the composer");
    steps.answered = Math.round((Date.now() - started) / 1000);
    assert.deepEqual(await routerCombos(host), [], "the first send creates no pool combos");
    assert.deepEqual(pageErrors, [], `uncaught renderer exceptions: ${pageErrors.join(" || ")}`);
    console.log(`PASS free on a fresh profile: router ${steps.router.mode} ${steps.router.url} (${steps.router.package}), chosen ${chosen.value}, answer after ${steps.answered - steps.sentAt} s (total ${steps.answered} s), combos []`);
    if (outDir) fs.writeFileSync(path.join(outDir, "free-receipt.json"), `${JSON.stringify({ ok: true, at: new Date().toISOString(), executable: executablePath, steps }, null, 2)}\n`);
  } catch (error) {
    await shot(page, "free-failed.png");
    console.error(`FAIL free on a fresh profile: ${error?.message ?? error}`);
    console.error(`steps: ${JSON.stringify(steps)}`);
    if (pageErrors.length) console.error(`uncaught exceptions:\n  ${pageErrors.slice(0, 5).join("\n  ")}`);
    process.exitCode = 1;
  } finally {
    if (app) {
      await Promise.race([app.close().catch(() => undefined), sleep(15_000)]);
      if (child && child.exitCode === null) killTree(pid);
    }
    const resolvedBase = path.resolve(tempBase);
    if (path.resolve(profile).startsWith(`${resolvedBase}${path.sep}`)) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
