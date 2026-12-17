// T-649 packaged COLD QUEUE acceptance: admitted input must be delivered even
// when the turn-completion callback never runs, because the app died mid-turn.
//
//   node packages/desktop/scripts/verify-t649-queue-delivery.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--queued N] [--keep]
//
// The reported live case: three `cc` rows sat admitted in the ledger with NO
// v4/queue_state pause fact, the session idle, and nothing ever promoted them.
// Source-level regressions prove the sweep and the ledger seed; this proves the
// user scenario on the packaged artifact:
//
//   RUNNING TURN -> USER QUEUES N INPUTS -> DURABLE ADMISSION -> APP KILLED
//   (the turn never settles, so no completion callback exists)
//   -> RESTART SAME PROFILE -> HOST SWEEP SEEDS FROM LEDGER -> N TURNS DELIVERED
//
// A local stub provider (openai chat-completions, SSE) holds the first turn open
// so the queued inputs land in the ledger. No paid provider, own profile, own
// workspace. Nothing of the operator's running app is touched.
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
  option("--receipt") ?? path.join(path.dirname(path.dirname(executablePath)), "t649-queue-delivery-receipt.json");
const queuedCount = Number(option("--queued") ?? 3);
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

/** The first chat request is held open; everything after it answers at once.
 * Holding only one turn is what makes "while the turn runs" observable without
 * racing the app's own parallel requests (titles, summarisation). */
async function startStubProvider() {
  const state = {
    port: 0,
    baseUrl: "",
    requests: [],
    pending: [],
    holdNext: true,
    answered: 0,
  };
  const release = () => {
    while (state.pending.length > 0) {
      const resolve = state.pending.pop();
      resolve();
    }
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const entry = { url: req.url, at: Date.now(), body, endedAt: null, id: state.requests.length };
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
      const id = `chatcmpl-t587-${state.answered}`;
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
      const found = state.requests.find(
        (request) => request.at >= since && request.body.includes(needle),
      );
      if (found) return found;
      await sleep(150);
    }
    return null;
  };
  /**
   * T-649 §9: containment alone is not delivery proof. A later request carries
   * earlier messages as history, so the needle must be the CURRENT user input:
   * the text of the LAST user message, not any earlier occurrence.
   */
  const currentInputOf = (body) => {
    try {
      const parsed = JSON.parse(body);
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const textOf = (message) => {
        const content = message?.content;
        if (typeof content === "string") return content;
        if (Array.isArray(content)) {
          return content
            .map((part) =>
              part && typeof part === "object" && typeof part.text === "string" ? part.text : "",
            )
            .filter(Boolean)
            .join("\n");
        }
        return "";
      };
      let lastUserIndex = -1;
      for (let index = 0; index < messages.length; index += 1) {
        if (messages[index]?.role === "user") lastUserIndex = index;
      }
      return lastUserIndex >= 0 ? textOf(messages[lastUserIndex]) : null;
    } catch {
      return null;
    }
  };
  const isCurrentInput = (body, needle) => {
    const current = currentInputOf(body);
    return typeof current === "string" && current.includes(needle);
  };
  const waitForCurrentInput = async (needle, timeoutMs, since = 0) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = state.requests.find(
        (request) => request.at >= since && isCurrentInput(request.body, needle),
      );
      if (found) return found;
      await sleep(150);
    }
    return null;
  };
  return { state, server, release, waitForBody, waitForCurrentInput, currentInputOf, isCurrentInput };
}

/** A custom provider through the supported legacy import path (same as T-419). */
function writeStubProviderConfig(profile, baseUrl) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t587-stub": {
        id: "t587-stub",
        name: "T-587 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t587-stub-key" },
        models: {
          "stub-model": {
            id: "stub-model",
            name: "T-587 stub model",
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
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, "config.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

function profileEnv(profile) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t587 ${path.basename(profile)}`,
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

async function ensureComposer(page) {
  if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) return true;
  await openSession(page);
  return (await page.locator('[data-testid="v4-composer"]').count()) > 0;
}

async function sendMessage(page, text) {
  const editable = page
    .locator(
      '[data-testid="v4-composer-input"], [data-testid="v4-composer"] textarea, [data-testid="v4-composer"] [contenteditable="true"]',
    )
    .first();
  if ((await editable.count()) === 0) return { sent: false, reason: "no editable composer input" };
  const send = page.locator('[data-testid="v4-composer-send"]').first();
  try {
    await editable.fill(text, { timeout: 15_000 });
    await sleep(300);
    await send.click({ timeout: 15_000 });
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
      }));
    return {
      present: Boolean(panel),
      autoDrain: panel?.getAttribute("data-queue-auto-drain") ?? null,
      paused: Boolean(document.querySelector('[data-testid="v4-queue-paused-banner"]')),
      items,
    };
  });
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

function payloadText(row) {
  try {
    const payload = JSON.parse(row.payload);
    return JSON.stringify(payload);
  } catch {
    return String(row.payload ?? "");
  }
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t649-queue-"));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "T-649 cold queue fixture\n");
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  if (outDir) fs.mkdirSync(outDir, { recursive: true });

  const report = {
    schema: "zaicode-t649-queue-delivery/1",
    at: new Date().toISOString(),
    executable: executablePath,
    fixtureOnly: true,
    queuedRequested: queuedCount,
    checks: {},
    timings: [],
    errors: [],
  };
  const stub = await startStubProvider();
  writeStubProviderConfig(profile, stub.state.baseUrl);
  let handle = null;
  try {
    handle = await openApp(profile, workspace);
    const { page } = handle;
    assert.ok(await ensureComposer(page), "the packaged composer mounts on the throw-away workspace");

    // 1. A real turn the stub holds open. It will NEVER settle: the app is
    // killed before the response is released, so no completion callback exists.
    const primer = "T-649 PRIMER hold this turn open";
    assert.ok((await sendMessage(page, primer)).sent, "the primer is accepted");
    const primerRequest = await stub.waitForBody(primer, 120_000);
    assert.ok(primerRequest, "the primer reached the provider (a real running turn)");
    report.checks.turnStarted = true;

    // 2. Queue N inputs while that turn runs.
    const queued = [];
    for (let index = 1; index <= queuedCount; index += 1) {
      const text = `T-649 QUEUED ${index} deliver after cold restart`;
      queued.push({ index, text, sent: await sendMessage(page, text) });
      await sleep(700);
    }
    report.checks.queuedAdmitted = queued;
    assert.deepEqual(
      queued.filter((entry) => !entry.sent.sent),
      [],
      "every queued input was accepted by the composer",
    );

    // 3. No preemption: nothing reached the provider while the turn is held.
    await sleep(3_000);
    const preempted = queued.filter((entry) =>
      stub.state.requests.some((request) => request.body.includes(entry.text)),
    );
    assert.deepEqual(preempted, [], "no queued input ran before the held turn settled");
    const duringHold = await queueSnapshot(page);
    report.checks.queueDuringHold = duringHold;
    assert.notEqual(duringHold.autoDrain, "false", "queue auto-drain stays on");
    assert.equal(duringHold.paused, false, "the queued inputs do not pause the queue");

    const dbPath = findDbFile(profile);
    assert.ok(dbPath, "the fixture wrote its own session ledger");
    let ledger = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      ledger = readLedger(dbPath);
      const admitted = ledger.filter((row) =>
        queued.some((entry) => payloadText(row).includes(entry.text)),
      );
      if (admitted.length === queuedCount) break;
      await sleep(700);
    }
    const admittedRows = ledger.filter((row) =>
      queued.some((entry) => payloadText(row).includes(entry.text)),
    );
    report.checks.durableAdmission = {
      admitted: admittedRows.length,
      statuses: admittedRows.map((row) => ({
        id: row.id,
        delivery: row.delivery,
        status: row.status,
        sequence: row.admitted_sequence,
      })),
    };
    assert.equal(admittedRows.length, queuedCount, "each queued input is durably admitted");
    assert.deepEqual(
      admittedRows.filter((row) => row.status !== "admitted"),
      [],
      "the queued rows are still admitted (the held turn never settled)",
    );
    assert.deepEqual(
      admittedRows.filter((row) => row.delivery === "startNow"),
      [],
      "no queued input was admitted on the preempting lane",
    );

    // 4. Kill the app mid-turn ABRUPTLY. The primer response is never released,
    // so the turn never settles and the normal after-turn promotion cannot run.
    // §9: no app.close() here — a graceful shutdown is a different boundary.
    // The disposable profile receives the same treatment as a crash: the process
    // tree dies with the held turn.
    const firstPid = handle.pid;
    if (firstPid) killTree(firstPid);
    handle = null;
    await sleep(2_500);
    report.checks.crashedWithTurnHeld = true;
    report.checks.termination = {
      sequence: 1,
      mode: "abrupt_kill_tree",
      gracefulCloseAttempted: false,
    };

    // 5. Restart the SAME profile and workspace. Only the Host delivery sweep can
    // seed the cold projection from the ledger and promote the queued rows.
    handle = await openApp(profile, workspace);
    const restartedAt = Date.now();
    const arrivals = [];
    for (const entry of queued) {
      const arrived = await stub.waitForCurrentInput(entry.text, 120_000, restartedAt);
      assert.ok(arrived, `queued ${entry.index} reached the provider after the cold restart`);
      arrivals.push({ entry, arrived });
    }
    report.timings = arrivals.map(({ entry, arrived }, index) => ({
      queued: entry.index,
      arrivedAt: arrived.at,
      afterRestartMs: arrived.at - restartedAt,
      afterPreviousArrivalMs:
        index === 0 ? null : arrived.at - arrivals[index - 1].arrived.at,
      // §9: the needle must be the CURRENT input, not historical context.
      textDelivered: stub.isCurrentInput(arrived.body, entry.text),
      currentInputProof: stub.currentInputOf(arrived.body)?.slice(0, 120) ?? null,
    }));
    report.checks.everyQueuedDelivered = report.timings.every((timing) => timing.textDelivered);
    assert.equal(report.checks.everyQueuedDelivered, true, "every queued text reached a later request");
    const arrivalOrder = report.timings.map((timing) => timing.arrivedAt);
    assert.deepEqual(
      arrivalOrder,
      [...arrivalOrder].sort((left, right) => left - right),
      "queued inputs were delivered in their admitted order",
    );

    // 6. The durable rows are promoted exactly once; the queue is not paused.
    let drained = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      drained = readLedger(dbPath);
      const pending = drained.filter(
        (row) => queued.some((entry) => payloadText(row).includes(entry.text)) && row.status === "admitted",
      );
      if (pending.length === 0) break;
      await sleep(1_500);
    }
    const finalRows = drained.filter((row) =>
      queued.some((entry) => payloadText(row).includes(entry.text)),
    );
    const promoted = finalRows.filter((row) => row.status === "promoted");
    report.checks.finalLedger = finalRows.map((row) => ({
      id: row.id,
      delivery: row.delivery,
      status: row.status,
      promotedMessageId: row.promoted_message_id,
    }));
    assert.equal(promoted.length, queuedCount, "each queued input was promoted exactly once");
    assert.equal(
      new Set(promoted.map((row) => row.promoted_message_id)).size,
      promoted.length,
      "no duplicate promotion",
    );
    // §9: correlate durable input id -> promoted message id -> the request that
    // carried it as its CURRENT input, so "delivered" names the same identity
    // the ledger recorded instead of an incidental substring.
    report.checks.deliveryIdentity = queued.map((entry) => {
      const row = finalRows.find((candidate) => payloadText(candidate).includes(entry.text));
      return {
        queued: entry.index,
        inputId: row?.id ?? null,
        admittedSequence: row?.admitted_sequence ?? null,
        promotedMessageId: row?.promoted_message_id ?? null,
        currentInputObserved: report.timings.some(
          (timing) => timing.queued === entry.index && timing.textDelivered === true,
        ),
      };
    });
    assert.deepEqual(
      report.checks.deliveryIdentity.filter(
        (identity) => !identity.inputId || !identity.promotedMessageId || !identity.currentInputObserved,
      ),
      [],
      "every delivery carries its durable identity and a current-input observation",
    );
    const afterDrain = await queueSnapshot(handle.page);
    report.checks.queueAfterDrain = afterDrain;
    assert.notEqual(afterDrain.autoDrain, "false", "auto-drain survived the cold restart");
    assert.equal(afterDrain.paused, false, "nothing paused the queue");

    report.summary = {
      queuedCount,
      afterRestartMs: report.timings.map((timing) => timing.afterRestartMs),
      maxAfterRestartMs: Math.max(...report.timings.map((timing) => timing.afterRestartMs)),
    };
    assert.deepEqual(handle.pageErrors, [], "no renderer exceptions during the sequence");
    report.ok = true;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    if (outDir) await handle.page.screenshot({ path: path.join(outDir, "t649-queue-delivered.png") }).catch(() => undefined);
    console.log(
      `PASS cold queue delivery: ${queuedCount} admitted inputs delivered after restart, ` +
        `restart->delivery ${report.timings.map((timing) => timing.afterRestartMs).join("/")} ms -> ${receiptPath}`,
    );
  } catch (error) {
    report.ok = false;
    report.failure = String(error?.message ?? error);
    console.error(`FAIL cold queue delivery: ${report.failure}`);
    if (outDir && handle) {
      await handle.page
        ?.screenshot({ path: path.join(outDir, "t649-queue-failed.png") })
        .catch(() => undefined);
    }
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = 1;
  } finally {
    stub.release();
    if (handle) {
      await Promise.race([handle.app.close().catch(() => undefined), sleep(15_000)]);
      if (handle.pid) killTree(handle.pid);
    }
    stub.server.closeAllConnections?.();
    stub.server.close();
    if (!keepProfile) {
      const resolvedBase = path.resolve(tempBase);
      const resolvedProfile = path.resolve(profile);
      if (resolvedProfile.startsWith(`${resolvedBase}${path.sep}`)) {
        try {
          fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
        } catch (error) {
          // An engine helper that outlived the app can still hold the folder. The verdict is
          // already written: a leftover temp folder is reported, not turned into a failure.
          console.warn(`profile left behind: ${resolvedProfile} (${error?.code ?? error})`);
        }
      }
    } else {
      console.log(`profile kept: ${profile}`);
    }
  }
}

void main();
