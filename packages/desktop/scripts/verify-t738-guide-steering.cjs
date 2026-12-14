// T-738 / SRC-554 packaged acceptance: mid-turn steering is NON-preemptive.
//
//   node packages/desktop/scripts/verify-t738-guide-steering.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE]
//
// The core/bootstrap seams prove the lane choice (core `steering`, bootstrap
// `session-flow`). This proves the operator sequence on the packaged artifact:
//
//   RUNNING TURN -> USER APPEND -> DURABLE ADMISSION (lane from the composer)
//   -> QUEUE PANEL "Suuna" (guide) ON THE OWN ITEM -> STILL NO PREEMPTION
//   -> CURRENT TURN SETTLES -> APPEND RECEIVES ITS OWN TURN
//
// A local stub provider holds the first turn open. Every provider request is
// recorded, so "the running turn kept running" and "the guide did not start a
// second concurrent turn" are observable facts, not inferences. When the first
// turn settles, the released Guide must carry the SAME text (identity is kept
// by the core `queue -> guide` promotion). Own profile, own workspace, no
// paid provider, own PID tree only.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");
const { openZaicodeQueue } = require("./zaicode-surface.cjs");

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
const outDir = option("--out");
const receiptPath =
  option("--receipt") ??
  path.join(path.dirname(path.dirname(executablePath)), "t738-guide-steering-receipt.json");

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

/** First chat request is held open; everything after answers at once. */
async function startStubProvider() {
  const state = { port: 0, baseUrl: "", requests: [], pending: [], holdNext: true, answered: 0 };
  const release = () => {
    while (state.pending.length > 0) state.pending.pop()();
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const entry = { at: Date.now(), body, endedAt: null, id: state.requests.length };
      state.requests.push(entry);
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub: only chat completions" } }));
        entry.endedAt = Date.now();
        return;
      }
      if (state.holdNext) {
        state.holdNext = false;
        await new Promise((resolve) => {
          state.pending.push(resolve);
        });
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const id = `chatcmpl-t738-${state.answered}`;
      send({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "stub-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }],
      });
      send({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "stub-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
      entry.endedAt = Date.now();
      state.answered += 1;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.port = server.address().port;
  state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
  const waitForBody = async (needle, timeoutMs, since = 0) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = state.requests.find((request) => request.at >= since && request.body.includes(needle));
      if (found) return found;
      await sleep(150);
    }
    return null;
  };
  return { state, server, release, waitForBody };
}

function writeStubProviderConfig(profile, baseUrl) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t738-stub": {
        id: "t738-stub",
        name: "T-738 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t738-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-738 stub model",
            attachment: true,
            tool_call: true,
            limit: { context: 200000, output: 8192 },
            modalities: { input: ["text", "image"], output: ["text"] },
            kinds: ["openai-compatible"],
            defaultKind: "openai-compatible",
          },
        },
      },
    },
  };
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(config, null, 2));
}

function profileEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t738 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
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
  const pageErrors = [];
  app.on("window", (window) =>
    window.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 500))),
  );
  let page;
  const deadline = Date.now() + 120_000;
  while (!page && Date.now() < deadline) {
    page = app.windows().find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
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
  return { app, page, pid, pageErrors };
}

async function openSession(page) {
  const candidates = [
    '[data-testid="v4-new-session"]',
    '[data-testid="v4-session-new"]',
    '[data-testid="v4-new-task"]',
    'button:has-text("New session")',
    'button:has-text("New task")',
    '[data-testid^="v4-session-item"]',
  ];
  for (const selector of candidates) {
    const target = page.locator(selector).first();
    if ((await target.count()) === 0) continue;
    await target.click({ timeout: 5_000 }).catch(() => undefined);
    await sleep(2_500);
    if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return selector;
  }
  return null;
}

async function sendMessage(page, text) {
  const editable = page
    .locator(
      '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
    )
    .first();
  if ((await editable.count()) === 0) return { sent: false, reason: "no editable composer input" };
  try {
    await editable.fill(text, { timeout: 15_000 });
    await sleep(300);
    await page.locator('[data-testid="v4-composer-send"]').first().click({ timeout: 15_000 });
    await sleep(1_000);
    return { sent: true };
  } catch (error) {
    return { sent: false, reason: String(error?.message ?? error).slice(0, 200) };
  }
}

async function queueSnapshot(page) {
  await openZaicodeQueue(page);
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="v4-queue"]');
    const items = [...document.querySelectorAll('[data-testid^="v4-queue-item-"]')]
      .filter((node) => node.hasAttribute("data-queue-item-id") && node.hasAttribute("data-dispatch-state"))
      .map((node) => ({
        id: node.getAttribute("data-queue-item-id"),
        dispatch: node.getAttribute("data-dispatch-state"),
        text: node.textContent?.slice(0, 200) ?? "",
        guideButton: Boolean(node.querySelector('[data-queue-action="guide"]')),
      }));
    return {
      present: Boolean(panel),
      autoDrain: panel?.getAttribute("data-queue-auto-drain") ?? null,
      paused: Boolean(document.querySelector('[data-testid="v4-queue-paused-banner"]')),
      items,
    };
  });
}

async function ensureComposer(page) {
  if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return true;
  await openSession(page);
  return (await page.locator('[data-testid="v4-composer"]').count()) > 0;
}

function findDbFile(profile) {
  const candidates = [
    path.join(profile, ".zaicode", "cli", "db", "db.sqlite"),
    path.join(profile, ".zcode", "cli", "db", "db.sqlite"),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return null;
}

function readLedger(dbPath) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        `select id, session_id, kind, delivery, payload, admitted_sequence, promoted_sequence,
                promoted_message_id, status
           from session_input order by admitted_sequence`,
      )
      .all();
  } finally {
    db.close();
  }
}

const payloadText = (row) => {
  try {
    return JSON.stringify(JSON.parse(row.payload));
  } catch {
    return String(row.payload ?? "");
  }
};

async function main() {
  const skip = Date.now();
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t738-guide-"));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "T-738 guide fixture\n");
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  if (outDir) fs.mkdirSync(outDir, { recursive: true });

  const report = {
    schema: "zaicode-t738-guide-steering/1",
    at: new Date().toISOString(),
    executable: executablePath,
    fixtureOnly: true,
    checks: {},
    timings: {},
    errors: [],
  };
  const stub = await startStubProvider();
  writeStubProviderConfig(profile, stub.state.baseUrl);
  let handle = null;
  try {
    handle = await openApp(profile, workspace);
    const { page } = handle;
    assert.ok(await ensureComposer(page), "the packaged composer mounts on the throw-away workspace");

    // 1. A real running turn, held open by the stub.
    const primer = "T-738 manage the workspace and keep working";
    assert.ok((await sendMessage(page, primer)).sent, "the primer is accepted");
    const primerRequest = await stub.waitForBody(primer, 120_000);
    assert.ok(primerRequest, "the primer reached the provider (a real running turn)");
    report.checks.turnStarted = true;

    // 2. One mid-turn addition through the ordinary composer lane.
    const guideText = "T-738 steer the running turn toward the tests directory";
    assert.ok((await sendMessage(page, guideText)).sent, "the mid-turn addition is accepted by the composer");
    const dbPath = findDbFile(profile);
    assert.ok(dbPath, "the fixture wrote its own session ledger");
    let admittedRow = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      admittedRow = readLedger(dbPath).find((row) => payloadText(row).includes(guideText)) ?? null;
      if (admittedRow) break;
      await sleep(500);
    }
    assert.ok(admittedRow, "the addition is durably admitted while the turn still runs");
    const admittedLane = admittedRow.delivery;
    report.checks.admission = { delivery: admittedLane, status: admittedRow.status };
    assert.notEqual(admittedLane, "startNow", "the addition was not admitted on the preempting lane");
    assert.ok(stub.state.requests.every((request) => !request.body.includes(guideText)),
      "the addition did not reach the provider before the running turn settled");
    report.checks.noPreemptionBeforeGuide = true;

    // 3. The operator's own guide gesture on that item.
    const before = await queueSnapshot(page);
    report.checks.queueDuringHold = before;
    const item = before.items.find((entry) => entry.guideButton);
    assert.ok(item, "the admitted addition shows a Guide (Suuna) control in the queue panel");
    const guideSelector = `[data-testid="v4-queue-item-${item.id}"] [data-queue-action="guide"]`;
    assert.equal(await page.locator(guideSelector).count(), 1, `exactly one guide control for item ${item.id}`);
    const clickedAt = Date.now();
    await page.locator(guideSelector).click({ timeout: 15_000 });
    await sleep(3_000);

    // 4. Still no preemption: the held turn is the only chat request, it never ended.
    const duringGuide = await queueSnapshot(page);
    report.checks.queueAfterGuide = duringGuide;
    assert.equal(primerRequest.endedAt, null, "the running turn is still running after the guide");
    assert.equal(
      stub.state.requests.filter((request) => request.at >= clickedAt && request.at - clickedAt < 3_000).length,
      0,
      "the guide did not start a concurrent provider turn",
    );
    report.checks.noPreemptionAfterGuide = true;
    report.timings.guideClickToSettleDelayMs = Date.now() - clickedAt;

    // 5. Settle the running turn; the guide is delivered with its own text.
    const releasedAt = Date.now();
    stub.release();
    const guidedArrival = await stub.waitForBody(guideText, 120_000, releasedAt);
    assert.ok(guidedArrival, "the guided addition received its own turn after the boundary");
    report.timings.releaseToGuidedTurnMs = guidedArrival.at - releasedAt;
    report.checks.guidedTextDelivered = true;

    // 6. Ledger: delivered once, no duplicate promotion, no replacement input.
    const finalRead = () => readLedger(dbPath).filter((row) => payloadText(row).includes(guideText));
    let rows = finalRead();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      rows = finalRead();
      if (rows.every((row) => row.status !== "admitted")) break;
      await sleep(1_000);
    }
    report.checks.finalLedger = rows.map((row) => ({
      delivery: row.delivery,
      status: row.status,
      promotedMessageId: row.promoted_message_id,
    }));
    assert.equal(rows.length, 1, "the guided addition is one ledger item, not a replacement copy");
    assert.deepEqual(
      stub.state.requests.filter((request) => request.body.includes(guideText)).length,
      1,
      "the guided addition was delivered to the provider exactly once",
    );

    // 7. The separate interrupt/stop path is still its own control.
    const stopControls = await page
      .locator('[data-testid*="stop"], [data-testid*="interrupt"]')
      .count();
    report.checks.separateStopControlPresent = stopControls > 0;

    const after = await queueSnapshot(page);
    report.checks.queueAfterDrain = after;
    assert.notEqual(after.autoDrain, "false", "queue auto-drain stayed on through the sequence");
    assert.deepEqual(handle.pageErrors, [], "no renderer exceptions during the sequence");

    report.ok = true;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    if (outDir) await page.screenshot({ path: path.join(outDir, "guide-steered.png") }).catch(() => undefined);
    console.log(
      `PASS T-738 guide steering: lane=${admittedLane}, no preemption before or after the guide, ` +
        `release->guided turn ${report.timings.releaseToGuidedTurnMs} ms -> ${receiptPath}`,
    );
  } catch (error) {
    report.ok = false;
    report.failure = String(error?.message ?? error);
    report.elapsedMs = Date.now() - skip;
    console.error(`FAIL T-738 guide steering: ${report.failure}`);
    if (outDir && handle) {
      const page = handle.app.windows().find((window) => !window.isClosed());
      await page?.screenshot({ path: path.join(outDir, "guide-failed.png") }).catch(() => undefined);
    }
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = 1;
  } finally {
    if (handle) {
      await Promise.race([handle.app.close().catch(() => undefined), sleep(15_000)]);
      if (handle.pid) killTree(handle.pid);
    }
    stub.server.close();
    const resolvedBase = path.resolve(tempBase);
    const resolvedProfile = path.resolve(profile);
    if (resolvedProfile.startsWith(`${resolvedBase}${path.sep}`)) {
      fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  }
}

main().catch((error) => {
  console.error(`FAIL T-738 guide steering harness: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
