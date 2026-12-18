// The "t40" phase of verify-live-session-acceptance.cjs (T40): a queued message
// pinned to a provider that disappeared while the message was queued. The chat
// has moved to a working provider; the queued message must go out on the chat's
// model, never chase the removed provider or loop on failures.
//
// Isolated fixture: two loopback providers (t40-a/model-a, t40-b/model-b) on the
// stub server; the first message holds its turn open on model-a long enough to
// queue a second message (pinned to model-a), switch the chat to model-b and
// remove provider t40-a from the profile's personal provider config (the
// runtime polls that file). What happened is read from the stub requests, the
// queue DOM and the session_input ledger, never from the screen.
const fs = require("node:fs");
const path = require("node:path");
const { check, crash, open, typeAndSend, until } = require("./live-session-harness.cjs");

const T40_PHASE_MS = 4 * 60_000;
const PROVIDER_A = "t40-a";
const PROVIDER_B = "t40-b";
const MODEL_A = "model-a";
const MODEL_B = "model-b";

function providerEntry(id, name, baseUrl, modelId) {
  return {
    id,
    name,
    kind: "openai-compatible",
    apiFormat: "openai-chat-completions",
    apiKeyRequired: false,
    source: "custom",
    enabled: true,
    options: { baseURL: baseUrl, apiKey: `${id}-key` },
    models: {
      [modelId]: {
        id: modelId,
        name: `${name} model`,
        attachment: true,
        tool_call: true,
        limit: { context: 200000, output: 8192 },
        modalities: { input: ["text"], output: ["text"] },
        kinds: ["openai-compatible"],
        defaultKind: "openai-compatible",
      },
    },
  };
}

function writeTwoProviderConfig(profile, baseUrl) {
  const dir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(dir, { recursive: true });
  const config = {
    provider: {
      [PROVIDER_A]: providerEntry(PROVIDER_A, "T40 A", baseUrl, MODEL_A),
      [PROVIDER_B]: providerEntry(PROVIDER_B, "T40 B", baseUrl, MODEL_B),
    },
  };
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config, null, 2));
}

/** Removes one provider rule from the personal provider config the runtime polls. */
function removeProviderFromPersonalConfig(profile, providerId) {
  const file = [
    path.join(profile, ".zaicode", "v2", "provider_config.json"),
    path.join(profile, ".zcode", "v2", "provider_config.json"),
  ].find((candidate) => fs.existsSync(candidate));
  if (!file) return { file: null, removed: 0 };
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  let removed = 0;
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (let index = node.length - 1; index >= 0; index -= 1) {
        const entry = node[index];
        const id = entry && typeof entry === "object" ? entry.providerId ?? entry.id : undefined;
        if (id === providerId) {
          node.splice(index, 1);
          removed += 1;
        } else {
          visit(entry);
        }
      }
    } else if (node && typeof node === "object") {
      for (const key of Object.keys(node)) visit(node[key]);
    }
  };
  visit(raw);
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  return { file, removed };
}

async function pickModel(page, providerId, modelId) {
  const trigger = page.getByTestId("chat-model-select-trigger").first();
  await trigger.click({ timeout: 30_000 });
  const item = page.getByTestId(`chat-model-select-item-custom:${providerId}:${modelId}`).first();
  await item.waitFor({ state: "visible", timeout: 15_000 });
  await item.click({ timeout: 15_000 });
  await page.keyboard.press("Escape");
}

function t40Script(text) {
  if (text.includes("T40-FIRST")) return { stream: 2000 };
  if (text.includes("T40-QUEUED")) return { say: "T40 queued message delivered" };
  return null;
}

/** Moves the session's stored model selection to the working provider (the operator's chat switch). */
function pointSessionAtModel(profile, providerId, modelId) {
  const { DatabaseSync } = require("node:sqlite");
  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
  const db = new DatabaseSync(file);
  try {
    const session = db.prepare("SELECT id FROM session ORDER BY time_created DESC LIMIT 1").get();
    if (!session) return false;
    const rows = db.prepare("SELECT id, data FROM session_entry WHERE type = 'runtime/model_selection' ORDER BY time_created").all();
    const selection = { modelId, providerId };
    if (rows.length === 0) {
      const now = Date.now();
      db.prepare(
        "INSERT INTO session_entry (id, session_id, type, time_created, time_updated, data) VALUES (?,?,?,?,?,?)",
      ).run(`model_selection:${providerId}:${modelId}`, session.id, "runtime/model_selection", now, now,
        JSON.stringify({ modelSelection: selection }));
      return true;
    }
    for (const row of rows) {
      let data = {};
      try { data = JSON.parse(row.data); } catch { data = {}; }
      const next = { ...data, modelSelection: { ...(data.modelSelection ?? {}), ...selection } };
      db.prepare("UPDATE session_entry SET data = ?, time_updated = ? WHERE id = ?").run(JSON.stringify(next), Date.now(), row.id);
    }
    return true;
  } finally {
    db.close();
  }
}

function ledgerRows(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const file = path.join(profile, ".zcode", "cli", "db", "db.sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT id, payload, status, status_reason FROM session_input ORDER BY time_created").all()
      .map((row) => {
        let text = "";
        try {
          const payload = JSON.parse(row.payload);
          text = payload.text ?? payload.conversationInputIntent?.text ?? "";
        } catch {
          text = "";
        }
        return { id: row.id, status: row.status, statusReason: row.status_reason, text };
      });
  } finally {
    db.close();
  }
}

async function t40Phase(ctx) {
  const { profile, project, model } = ctx;
  writeTwoProviderConfig(profile, model.baseUrl);
  ctx.app = await open(profile, project);
  const { page } = ctx.app;
  await pickModel(page, PROVIDER_A, MODEL_A);
  await typeAndSend(page, "T40-FIRST run the long turn on provider A");
  const first = await until("the first turn reaches the stub on provider A",
    () => model.agent().find((request) => request.text.includes("T40-FIRST")), 60_000);
  check("T40 first turn runs on provider A", first.model === MODEL_A, { model: first.model });

  await until("the first turn is still running", async () =>
    page.getByTestId("v4-stop").first().isVisible().catch(() => false), 20_000);
  await typeAndSend(page, "T40-QUEUED message pinned to the removed provider");
  await until("the second message queues behind the running turn", () =>
    ledgerRows(profile).some((row) => row.text.includes("T40-QUEUED") && row.status === "admitted"), 20_000);

  // The operator's chat stays on A while queued; the app dies mid-turn (as on a crash),
  // the provider is gone and the chat's model was moved to the working provider. The
  // next start must deliver the admitted queued input on the chat's model.
  await crash(ctx.app);
  ctx.app = null;
  const removal = removeProviderFromPersonalConfig(profile, PROVIDER_A);
  const moved = pointSessionAtModel(profile, PROVIDER_B, MODEL_B);
  ctx.app = await open(profile, project);
  const { page: restarted } = ctx.app;
  const queued = await until("the queued message is delivered after the restart",
    () => model.agent().find((request) => request.text.includes("T40-QUEUED")), 120_000);
  check("T40 the queued message goes out on the chat's current model, not the removed provider",
    queued.model === MODEL_B && moved && removal.removed > 0,
    { model: queued.model, expected: MODEL_B, moved, removal });

  await until("the queued message leaves the queue", () =>
    ledgerRows(profile).some((row) => row.text.includes("T40-QUEUED") && row.status !== "admitted"), 30_000);
  const queuedRequests = model.agent().filter((request) => request.text.includes("T40-QUEUED"));
  const ledger = ledgerRows(profile);
  const failed = ledger.filter((row) => row.status === "failed");
  const paused = await restarted.getByTestId("v4-queue-paused-banner").count() > 0;
  check("T40 the queued message is delivered once with no failure loop",
    queuedRequests.length === 1 && failed.length === 0 && !paused,
    { requests: queuedRequests.length, failed, paused, ledger });
}

module.exports = { T40_PHASE_MS, t40Phase, t40Script };
