// T-540 packaged T-535 logical-schema compatibility recovery acceptance.
//
//   node packages/desktop/scripts/verify-t540-schema-probe.cjs <ZAICODE.exe> [--out FILE] [--workspace DIR]
//
// Drives the packaged renderer's dual-gated producer seam. The snapshot injected
// by the probe is the live Host's own projected snapshot; frames travel through
// the shipped barrier/decoder/strict-assembler/store path. Fabricating a
// renderer event, patching app.asar, or reading source-test output is not used.
//
// Own throw-away profile, off-screen/unfocusable windows, kill only this PID tree.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const exe = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-accept-t540/win-unpacked/ZAICODE.exe"));
const outFile = path.resolve(option("--out") ?? path.join(path.dirname(exe), "t540-schema-probe-receipt.json"));
const workspaceArg = option("--workspace");
const runId = `t540-packaged-${Date.now()}`;

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch { /* already gone */ }
}
function sha256(file) {
  const crypto = require("node:crypto");
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function identity() {
  const meta = path.join(path.dirname(exe), "resources", "build-meta.json");
  return fs.existsSync(meta) ? JSON.parse(fs.readFileSync(meta, "utf8")) : null;
}

async function main() {
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t540-"));
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  const workspace = path.resolve(workspaceArg ?? fs.mkdtempSync(path.join(tempBase, "zaicode-t540-ws-")));
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "T-540 disposable acceptance workspace\n");

  const env = {
    ...process.env,
    ZCODE_ENV: "production",
    VITE_ZCODE_E2E_STORE_BRIDGE: "1",
    ZCODE_E2E_RUN_ID: runId,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t540 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT)/i.test(key)) delete env[key];
  }

  const receipt = {
    schema: "zaicode-t540-schema-probe/1",
    startedAt: new Date().toISOString(),
    executable: exe,
    identity: identity(),
    executableSha256: fs.existsSync(exe) ? sha256(exe) : null,
    runId,
    profile,
    workspace,
    packageBridgePresent: false,
    sessionId: null,
    red: null,
    green: null,
    reconnect: null,
    pageErrors: [],
    consoleErrors: [],
  };
  let app;
  let pid = 0;
  try {
    app = await _electron.launch({
      executablePath: exe,
      args: [`--user-data-dir=${profile}`, `--open-workspace=${workspace}`, ...QUIET_LAUNCH_ARGS],
      cwd: profile,
      env,
      timeout: 120_000,
    });
    installQuietWindows(app);
    pid = app.process().pid;
    assert.equal(path.resolve(await app.evaluate(({ app: a }) => a.getPath("userData"))), path.resolve(profile), "isolated profile");
    for (const window of app.windows()) {
      window.on("pageerror", (error) => receipt.pageErrors.push(String(error?.stack ?? error).slice(0, 400)));
      window.on("console", (message) => {
        if (message.type() === "error") receipt.consoleErrors.push(message.text().slice(0, 400));
      });
    }

    const deadline = Date.now() + 90_000;
    let page;
    while (!page && Date.now() < deadline) {
      page = app.windows().find((w) => !w.isClosed() && w.url().includes("/out/renderer/index.html"));
      if (!page) await sleep(500);
    }
    assert.ok(page, "packaged main window opened");
    await page.waitForFunction(() => Boolean(window.__t540SchemaProbeE2E), null, { timeout: 90_000 });
    receipt.packageBridgePresent = true;

    // Create a real session through the packaged composer. The probe reuses the
    // Host's own delivered snapshot; no snapshot payload is fabricated here.
    const input = page.locator('[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]').first();
    await input.waitFor({ timeout: 90_000 });
    await input.click({ timeout: 30_000 });
    await page.keyboard.type("T-540 packaged schema compatibility acceptance probe");
    const send = page.locator('[data-testid="v4-composer-send"]').first();
    // A draft is already a real warm Host session; the send button may stay
    // disabled without a provider credential, which is fine for this acceptance.
    if (await send.count()) {
      try {
        await send.click({ timeout: 5_000 });
      } catch {
        await page.keyboard.press("Enter");
      }
    } else {
      await page.keyboard.press("Enter");
    }
    receipt.composerProbe = await page.evaluate(() => ({
      value: (document.querySelector('[data-testid="v4-composer-input"]')?.value ?? "").slice(0, 120),
      sendDisabled: Boolean(document.querySelector('[data-testid="v4-composer-send"]')?.disabled),
      warmSessions: window.__t540SchemaProbeE2E?.sessions() ?? [],
    }));

    // Wait for a real warm session with a Host snapshot.
    let sessionId = null;
    for (let i = 0; i < 120; i += 1) {
      sessionId = await page.evaluate(() => {
        const bridge = window.__t540SchemaProbeE2E;
        if (!bridge) return null;
        for (const id of bridge.sessions()) {
          const result = bridge.observe(id);
          if (result.generation !== null && result.terminalReason === null) return id;
        }
        return null;
      });
      if (sessionId) break;
      await sleep(1000);
    }
    assert.ok(sessionId, "a real Host-backed warm session with a snapshot must exist");
    receipt.sessionId = sessionId;
    // E2E keep-warm is 1s; pin this real session's store so the same route
    // survives the full RED -> reconnect -> restart -> GREEN sequence.
    assert.equal(await page.evaluate((id) => window.__t540SchemaProbeE2E.pin(id), sessionId), true, "pin the probed session store");

    // RED: incompatible logical snapshot through the real assembler.
    receipt.red = await page.evaluate((id) => window.__t540SchemaProbeE2E.probe(id, "incompatible"), sessionId);
    const redSubs = await page.evaluate(() => window.__t540SchemaProbeE2E.observeTransport().subscribeCount);
    assert.equal(redSubs, 1, "one initial Host subscribe before RED");
    receipt.red.subscribeCount = redSubs;
    assert.equal(receipt.red.status, "error", "RED must fail closed");
    assert.equal(receipt.red.terminalReason, "proto.frameAssemblyInvalidPayload");
    assert.match(String(receipt.red.schemaIssue), /code=unrecognized_keys path=payload\.snapshot\.control\.lastError\.attribution keys=leakedProducerField/u);

    // Same faulted generation: repeated passive observations never auto-retry.
    const passive = await page.evaluate((id) => {
      const bridge = window.__t540SchemaProbeE2E;
      const first = bridge.observe(id);
      const second = bridge.observe(id);
      return { first, second };
    }, sessionId);
    assert.equal(passive.second.subscriptionId, passive.first.subscriptionId, "no reconnect storm inside one generation");
    assert.equal(passive.second.terminalReason, "proto.frameAssemblyInvalidPayload");
    const passiveSubs = await page.evaluate(() => window.__t540SchemaProbeE2E.observeTransport().subscribeCount);
    assert.equal(passiveSubs, redSubs, "passive observation never reconnects in a faulted generation");
    receipt.passive = passive;
    receipt.passive.subscribeCount = passiveSubs;

    // One explicit user reconnect is one real attempt (T-535 contract), with no
    // generation change and no automatic storm behind the single user action.
    receipt.reconnect = await page.evaluate(async (id) => {
      const before = window.__t540SchemaProbeE2E.observe(id);
      await window.__t540SchemaProbeE2E.reconnect(id);
      return { before, after: window.__t540SchemaProbeE2E.observe(id) };
    }, sessionId);
    assert.equal(receipt.reconnect.after.generation, receipt.red.generation, "a user reconnect does not fabricate a runtime generation");
    assert.notEqual(receipt.reconnect.after.subscriptionId, receipt.reconnect.before.subscriptionId, "the reconnect button performs a real subscription");
    const reconnectSubs = await page.evaluate(() => window.__t540SchemaProbeE2E.observeTransport().subscribeCount);
    assert.equal(reconnectSubs, redSubs + 1, "one explicit reconnect is exactly one Host subscribe");
    receipt.reconnect.subscribeCount = reconnectSubs;

    // GREEN: re-inject RED on the current subscription, then advance the runtime
    // generation at the SAME physical wire and deliver a compatible frame.
    const red2 = await page.evaluate((id) => {
      const b = window.__t540SchemaProbeE2E;
      const sub = b.observe(id).subscriptionId;
      return sub ? b.probe(id, "incompatible") : b.observe(id);
    }, sessionId);
    assert.equal(red2.terminalReason, "proto.frameAssemblyInvalidPayload");
    const red2Subs = await page.evaluate(() => window.__t540SchemaProbeE2E.observeTransport().subscribeCount);
    assert.equal(red2Subs, reconnectSubs, "re-faulting does not spawn a reconnect storm");
    receipt.red2 = red2;
    receipt.red2.subscribeCount = red2Subs;

    receipt.entriesBeforeRestart = await page.evaluate(() => window.__t540SchemaProbeE2E.entryDiagnostics());
    const restarted = await page.evaluate((id) => window.__t540SchemaProbeE2E.probe(id, "restart"), sessionId);
    await sleep(2000);
    const greenDiag = await page.evaluate((id) => {
      const b = window.__t540SchemaProbeE2E;
      return {
        transportAfterRestart: b.observeTransport(),
        sessions: b.sessions(),
        entries: b.entryDiagnostics(),
        observed: b.observe(id),
      };
    }, sessionId);
    receipt.greenDiag = greenDiag;
    const afterRestart = await page.evaluate((id) => window.__t540SchemaProbeE2E.probe(id, "compatible"), sessionId);
    assert.equal(afterRestart.generation, restarted.generation, "runtime generation advanced");
    assert.equal(afterRestart.status, "live", "GREEN must recover at the same wire version");
    assert.equal(afterRestart.terminalReason, null);
    const greenSubs = await page.evaluate(() => window.__t540SchemaProbeE2E.observeTransport().subscribeCount);
    assert.equal(greenSubs, red2Subs + 1, "one runtime generation gives exactly one reconnect");
    receipt.green = { restarted, afterRestart, subscribeCount: greenSubs };

    receipt.result = "PASS";
  } finally {
    receipt.finishedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(receipt, null, 2));
    killTree(pid);
  }
  console.log(JSON.stringify({ result: receipt.result, receipt: outFile, sessionId: receipt.sessionId }, null, 2));
}

main().catch((error) => {
  console.error("T540_PACKAGED_FAIL", error);
  process.exitCode = 1;
});
