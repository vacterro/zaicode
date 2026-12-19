// The "goal" and "restart" phases of verify-live-session-acceptance.cjs: a goal cut by a
// crash or ended by an exit (T38, T46, SRC-044). What the goal did is read from the
// stored goal, the sidebar's index and the stub model, never from the screen.
const fs = require("node:fs");
const path = require("node:path");
const { shutdown } = require("./verify-t427-audit-autopilot.cjs");
const { submitTurn } = require("./verify-director-actual-executor-e2e.cjs");
const {
  check,
  crash,
  installSaipen,
  open,
  openLastSession,
  power,
  turn,
  typeAndSend,
  until,
} = require("./live-session-harness.cjs");

/** The stored goals of the profile. */
function storedGoals(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(profile, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
  try {
    return db.prepare(
      "SELECT target_id AS id, status, objective, pause_origin AS pausedBy, active_run_started_at AS runStartedAt FROM session_target",
    ).all().filter((row) => row.objective.includes("ACC-GOAL"));
  } finally {
    db.close();
  }
}

/** The sidebar's durable copy of a session (tasks-index): what the start after an exit or a crash reads. */
function indexedTask(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const file = path.join(profile, ".zaicode", "v2", "tasks-index.sqlite");
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT task_status AS status, meta_json AS meta FROM tasks WHERE deleted = 0").all();
    const row = rows.map((value) => ({ status: value.status, target: JSON.parse(value.meta).target ?? null }))
      .find((value) => value.target?.objective?.includes("ACC-GOAL"));
    return row ?? null;
  } finally {
    db.close();
  }
}

// A goal's turns, not the quality challenger that reviews one: it quotes the goal too.
const goalRequests = (model, from) => model.agent().slice(from)
  .filter((request) => request.text.includes("ACC-GOAL") && !request.text.includes("QUALITY CHALLENGER"));

async function goalPhase(ctx) {
  const { profile, project, model } = ctx;
  installSaipen(project)("init", "--claude");
  ctx.app = await open(profile, project);
  let { page } = ctx.app;
  await turn(page, model, () => submitTurn(page, "ACC-SETUP hello"), "setup turn");
  await power(page, "on").click();
  await power(page, "off").waitFor({ timeout: 20_000 });
  const from = model.agent().length;
  await typeAndSend(page, "/goal ACC-GOAL finish the fixture");
  await until("the goal turn reaches the model", () => goalRequests(model, from).length > 0);
  const [cut] = storedGoals(profile);
  // The operator's case: the app dies while the goal runs. The next start closes the cut run
  // and parks the goal by the system when the session is first read; cc must take it up.
  await crash(ctx.app);
  ctx.app = await open(profile, project);
  page = ctx.app.page;
  await openLastSession(page);
  check("T38 SAIPEN is still off", (await power(page, "off").count()) > 0);
  const before = model.agent().length;
  await typeAndSend(page, "cc");
  const again = await until("cc reaches the model", () => goalRequests(model, before)[0]).catch(() => null);
  const [row] = storedGoals(profile);
  check(
    "T38 cc with SAIPEN off takes the goal a crash cut up again",
    Boolean(again) && row?.status === "active" && row.id === cut?.id &&
      row.runStartedAt != null && row.runStartedAt !== cut.runStartedAt,
    { cut, row, requests: goalRequests(model, before).length },
  );
}

/**
 * A start after a crash continues what the sidebar's index holds: a session cut off
 * with its goal still active (SRC-044, Auto-retry on). An exit is not a crash: like a
 * Stop it ends the turn, and the goal waits, kept, for the operator's cc (T38).
 */
async function restartPhase(ctx) {
  const { profile, project, model } = ctx;
  ctx.app = await open(profile, project, { autoRetry: "on" });
  let { page } = ctx.app;
  await turn(page, model, () => submitTurn(page, "ACC-SETUP hello"), "setup turn");
  let from = model.agent().length;
  await typeAndSend(page, "/goal ACC-GOAL finish the fixture");
  // A goal turn of the fixture streams for 24 s. The index learns the goal when one ends.
  const indexed = await until("the index holds the goal", () => indexedTask(profile)?.target?.status === "active" && indexedTask(profile), 90_000)
    .catch(() => indexedTask(profile));
  check("the index holds the goal once its first turn ended", indexed?.target?.status === "active", indexed);
  const ongoing = await until("the goal goes on to its next turn", () => goalRequests(model, from)[1], 60_000).catch(() => null);
  check("/goal goes on to a next turn by itself", Boolean(ongoing), { requests: goalRequests(model, from).length });
  if (!ongoing) return;

  const [cut] = storedGoals(profile);
  await crash(ctx.app);
  from = model.agent().length;
  // T61: recovery can start and finish a normal 24 s reply before open() returns.
  // Keep the resumed turn streaming until the app disconnects, even on a slow launch.
  ctx.holdGoal = true;
  const startedAt = Date.now();
  ctx.app = await open(profile, project, { autoRetry: "on" });
  page = ctx.app.page;
  // What the recovery owners saw, every 5 s, for a failure to name its cause.
  const samples = [];
  const sampler = setInterval(() => {
    page.evaluate(() => ({
      looked: sessionStorage.getItem("zaicode-crash-resume-done"),
      safety: localStorage.getItem("zaicode-retry-safety-v1"),
      status: [...document.querySelectorAll("aside, nav")].map((e) => e.innerText).join(" | ").replace(/\s+/g, " ").slice(0, 240),
    })).then((sample) => samples.push({ at: Math.round((Date.now() - startedAt) / 1000), ...sample }), () => undefined);
  }, 5_000);
  const again = await until("the goal streams after a crash", () => {
    const request = goalRequests(model, from)[0];
    return request?.streamed > 1 && !request.closed && request;
  }, 120_000).catch(() => null)
    .finally(() => clearInterval(sampler));
  const goals = storedGoals(profile);
  // The crash resume looks once per start and never after a window reload: name what this start was.
  const start = await page.evaluate(() => ({
    navigation: performance.getEntriesByType("navigation")[0]?.type ?? null,
    looked: sessionStorage.getItem("zaicode-crash-resume-done") === "1",
  })).catch((error) => ({ error: String(error) }));
  const seen = { afterSeconds: again && Math.round((again.at - startedAt) / 1000), requests: goalRequests(model, from).length, start, cut, goals, ...(again ? {} : { samples }) };
  seen.streaming = Boolean(again && !again.closed);
  check("/goal goes on by itself after a crash, once", seen.streaming && seen.requests === 1 && goals.length === 1 && goals[0].status === "active" && goals[0].id === cut.id, seen);
  if (!again) return;

  await shutdown(ctx.app);
  ctx.holdGoal = false;
  from = model.agent().length;
  ctx.app = await open(profile, project, { autoRetry: "on" });
  page = ctx.app.page;
  // The start's one look for cut-off sessions comes after 25 s and confirms 10 s later.
  await page.waitForTimeout(45_000);
  const [kept] = storedGoals(profile);
  check("after an exit nothing starts by itself and the goal is kept",
    goalRequests(model, from).length === 0 && kept?.status === "active" && kept.id === cut.id, { requests: goalRequests(model, from).length, kept });
  await openLastSession(page);
  await typeAndSend(page, "cc");
  const taken = await until("cc reaches the model", () => goalRequests(model, from)[0]).catch(() => null);
  const [row] = storedGoals(profile);
  check("cc takes the kept goal up after an exit", Boolean(taken) && row?.status === "active" && row.id === cut.id, { row });
}

const goalScript = (text) => (text.includes("ACC-GOAL") ? { stream: 400 } : null);

const SLOW_VERIFIER_DELAY_MS = 135_000;

// T41: a slow completion verifier used to be cut at 120 s and reported as cancelled.
// The stub holds its verdict past that old cutoff; the runtime must still accept the
// answer and record the verification as completed, not cancelled.
async function slowVerifierPhase(ctx) {
  const { profile, project, model } = ctx;
  ctx.app = await open(profile, project);
  const { page } = ctx.app;
  await turn(page, model, () => submitTurn(page, "ACC-SETUP hello"), "setup turn");
  const from = model.requests.length;
  await typeAndSend(page, "/goal ACC-GOAL slow completion check");
  const verifier = await until("the completion verifier asks the model",
    () => model.requests.slice(from).find((request) => request.verifier), 120_000);
  const answered = await until("the slow completion verifier answers",
    () => (verifier.answeredAt ? verifier : null), SLOW_VERIFIER_DELAY_MS + 60_000);
  const waitedMs = answered.answeredAt - answered.at;
  const done = await until("the completion verifier records a completed check", () => {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(path.join(profile, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
    try {
      const entries = db.prepare(
        "SELECT time_created AS at, data FROM session_entry WHERE type = 'target_completion_verification' ORDER BY time_created",
      ).all().map((row) => ({ at: row.at, payload: JSON.parse(row.data).payload })).filter((entry) => entry.payload);
      const started = entries.find((entry) => entry.payload.status === "started");
      const completed = entries.find((entry) => entry.payload.status === "completed");
      if (!started || !completed) return null;
      const cancelledBefore = entries.some((entry) =>
        entry.payload.status === "cancelled" && entry.at <= completed.at && entry.payload.verificationId === completed.payload.verificationId);
      return { started, completed, cancelledBefore, entries };
    } finally {
      db.close();
    }
  }, 90_000);
  const eventMs = done.completed.at - done.started.at;
  const verification = done.completed.payload.verification ?? {};
  check(
    "T41 a completion check slower than 120 s answers and is recorded completed, not cancelled",
    waitedMs > 120_000 && waitedMs < 600_000 && eventMs > 120_000 &&
      !done.cancelledBefore && String(verification.reason ?? "").includes("The slow fixture answered."),
    {
      waitedMs,
      eventMs,
      verifierAt: answered.at,
      answeredAt: answered.answeredAt,
      statuses: done.entries.map((entry) => entry.payload.status),
      verification,
    },
  );
}

const goalPhases = {
  goal: { run: goalPhase, script: goalScript },
  restart: {
    run: restartPhase,
    script: (text, request, ctx) => ctx.holdGoal && text.includes("ACC-GOAL") && !text.includes("QUALITY CHALLENGER")
      ? { stream: Infinity } : goalScript(text),
    // The goal is unfinished after every turn, so it goes on to a next one.
    verdict: { passed: false, reason: "The fixture is not finished yet.", nextAction: "Finish the fixture." },
  },
  "slow-verifier": {
    run: slowVerifierPhase,
    script: goalScript,
    verdict: { passed: true, reason: "The slow fixture answered." },
    verdictDelayMs: SLOW_VERIFIER_DELAY_MS,
    timeoutMs: 6 * 60_000,
  },
};

module.exports = { goalPhases };
