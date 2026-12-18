// The "task" phase of verify-live-session-acceptance.cjs: one worker and bounded
// tasks on the Agents and Tasks page (T31, A3). What happened is read from the
// queue's own table, the project folder and the stub model.
const fs = require("node:fs");
const path = require("node:path");
const { STUB_MODEL_ID, STUB_PROVIDER_ID } = require("./verify-t427-audit-autopilot.cjs");
const { openZaicodePage, storedAutopilot } = require("./director-operator-steps.cjs");
const { check, open, until } = require("./live-session-harness.cjs");
const { clickableAtCenter } = require("./zaicode-surface.cjs");

const AGENT_ID = "zaicode-agent:live-implementer";

function withQueue(profile, read) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(profile, ".zaicode", "v2", "tasks-index.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return read(db);
  } finally {
    db.close();
  }
}

/** A worker on the stub model, so no task can borrow a real router's pool. */
function addWorker(profile) {
  withQueue(profile, (db) => {
    const now = Date.now();
    db.prepare(
      `insert into zaicode_agents (agent_id, name, role, instructions, enabled, model_selection, provider_ref,
         model_ref, tool_policy_json, backend, created_at, updated_at) values (?,?,?,?,1,?,?,?,?,?,?,?)`,
    ).run(
      AGENT_ID, "Live worker", "implementer", "Do the task as written.",
      JSON.stringify({ providerId: STUB_PROVIDER_ID, modelId: STUB_MODEL_ID }), STUB_PROVIDER_ID, STUB_MODEL_ID,
      JSON.stringify({ permissionMode: "yolo" }), "direct", now, now,
    );
  });
}

const jobsOf = (profile, word) =>
  withQueue(profile, (db) =>
    db.prepare(
      `select job_id as id, status, attempt, started_at as startedAt, finished_at as finishedAt, session_id as sessionId,
         result_summary as result, error, retry_of_job_id as retryOf from zaicode_jobs where instructions like ? order by created_at`,
    ).all(`%${word}%`));

const ENDED = ["completed", "failed", "cancelled"];

/**
 * Notifications stay until they are dismissed, and in a narrow window the inspector of
 * the selected task lies over the queue: either can cover a button. As an operator
 * would, the driver dismisses the notifications or closes the inspector first, then
 * clicks the button itself.
 */
async function clickFree(locator, label) {
  const page = locator.page();
  const dismiss = page.getByRole("button", { name: "Dismiss all", exact: true }).first();
  // A single card has no "Dismiss all", only its own close button.
  const card = page.locator("[data-zaicode-toast-close]").first();
  const inspector = page.locator('[data-zaicode-inspector-overlay="open"] > button').first();
  const free = await until(`${label} is not covered`, async () => {
    const hit = await clickableAtCenter(locator);
    if (hit) return hit;
    if (await dismiss.isVisible().catch(() => false)) await dismiss.click().catch(() => undefined);
    else if (await card.isVisible().catch(() => false)) await card.click().catch(() => undefined);
    else if (await inspector.isVisible().catch(() => false)) await inspector.click().catch(() => undefined);
    return null;
  }, 60_000);
  await free.click();
}

async function addTask(page, text) {
  await clickFree(page.getByRole("button", { name: "New task", exact: true }), "New task");
  await page.locator('textarea[placeholder^="What should be done?"]').fill(text);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
}

/** A row's own button. The row is found by the first line of its task. */
const rowButton = (page, word, name) =>
  page.locator('[role="button"]', { hasText: word }).filter({ has: page.getByRole("button", { name, exact: true }) })
    .first().getByRole("button", { name, exact: true });

function taskScript(text, request) {
  const user = request.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content)).join("\n");
  const answered = request.messages.some((message) => message.role === "tool");
  if (user.includes("ACC-WRITE") && !answered) {
    return { tool: "Write", input: { file_path: path.join(request.project, "result.txt"), content: "made by the worker\n" } };
  }
  if (user.includes("ACC-FAIL") && !fs.existsSync(path.join(request.project, "repaired.txt"))) return { refuse: 400 };
  if (user.includes("ACC-HANG")) return { stream: 2_000 };
  return { say: "The task is done." };
}

async function taskPhase(ctx) {
  const { profile, project, model } = ctx;
  ctx.app = await open(profile, project);
  const { page } = ctx.app;
  await until("the queue's tables", () => {
    try { return withQueue(profile, (db) => db.prepare("select count(*) as n from zaicode_agents").get()); } catch { return false; }
  });
  addWorker(profile);
  await openZaicodePage(page);
  const settled = (word, at = -1) => until(`${word} ends`, () => {
    const job = jobsOf(profile, word).at(at);
    return job && ENDED.includes(job.status) && job;
  }, 120_000);

  await addTask(page, "ACC-WRITE create result.txt");
  const [written, ...extra] = [await settled("ACC-WRITE"), ...jobsOf(profile, "ACC-WRITE").slice(1)];
  const file = path.join(project, "result.txt");
  check("T31 A3 a task is dispatched, worked on and completed once",
    written.status === "completed" && written.attempt === 1 && written.startedAt && written.sessionId && extra.length === 0 &&
    fs.existsSync(file) && fs.readFileSync(file, "utf8") === "made by the worker\n", written);

  await addTask(page, "ACC-FAIL first refused, then repaired");
  const failed = await settled("ACC-FAIL");
  check("T31 A3 a refused task ends as failed, with its reason", failed.status === "failed" && Boolean(failed.error), failed);
  fs.writeFileSync(path.join(project, "repaired.txt"), "yes\n");
  await clickFree(rowButton(page, "ACC-FAIL", "Retry"), "Retry of ACC-FAIL");
  await until("the retry is a task of its own or a second attempt", () => {
    const jobs = jobsOf(profile, "ACC-FAIL");
    return jobs.length > 1 || jobs[0].attempt > failed.attempt;
  }, 30_000);
  const retried = await settled("ACC-FAIL");
  check("T31 A3 Retry completes it", retried.status === "completed", jobsOf(profile, "ACC-FAIL"));

  await addTask(page, "ACC-HANG runs until it is stopped");
  const hanging = await until("the long task reaches the model", () => model.agent().find((request) => request.text.includes("ACC-HANG")), 60_000);
  await clickFree(rowButton(page, "ACC-HANG", "Stop"), "Stop of ACC-HANG");
  const stopped = await settled("ACC-HANG");
  await until("the stopped worker lets its request go", () => hanging.closed, 30_000);
  const asked = model.agent().filter((request) => request.text.includes("ACC-HANG")).length;
  await page.waitForTimeout(6_000);
  const askedAfter = model.agent().filter((request) => request.text.includes("ACC-HANG")).length;
  check("T31 A3 Stop cancels the task and its worker", stopped.status === "cancelled" && hanging.closed && askedAfter === asked,
    { ...stopped, requestsAfterStop: askedAfter - asked });

  await page.getByRole("button", { name: "Autopilot: on", exact: true }).first().click();
  await until("Autopilot is off", () => storedAutopilot(profile) === "0", 20_000);
  await addTask(page, "ACC-WAIT starts by hand only");
  await until("the task is in the queue", () => jobsOf(profile, "ACC-WAIT").length === 1, 20_000);
  await page.waitForTimeout(8_000);
  const waiting = jobsOf(profile, "ACC-WAIT")[0];
  check("T31 A3 with Autopilot off the operator's task waits", !waiting.startedAt && !ENDED.includes(waiting.status), waiting);
  await clickFree(rowButton(page, "ACC-WAIT", "Run"), "Run of ACC-WAIT");
  const byHand = await settled("ACC-WAIT");
  check("T31 A3 Run starts it all the same", byHand.status === "completed" && storedAutopilot(profile) === "0", byHand);
}

module.exports = { ENDED, addTask, addWorker, clickFree, jobsOf, rowButton, taskPhase, taskScript, withQueue };
