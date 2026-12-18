const fs = require("node:fs");
const path = require("node:path");
const { submitTurn } = require("./verify-director-actual-executor-e2e.cjs");
const { openZaicodeQueue } = require("./zaicode-surface.cjs");
const { check, open, stopButton, turn, typeAndSend, until } = require("./live-session-harness.cjs");

const GOAL = "IDLE-QUEUE-GOAL";
const OTHER = "IDLE-QUEUE-KEEP-HELD";
const ATTACHMENT = "IDLE-QUEUE-ATTACHMENT-CONTENT";

function idleQueueScript(_text, request) {
  const lastUser = request.messages.findLast((message) => message.role === "user");
  return JSON.stringify(lastUser ?? "").includes(GOAL) ? { stream: 2000 } : null;
}

function storedGoal(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(profile, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT target_id, status FROM session_target WHERE objective = ?").get(GOAL);
  } finally {
    db.close();
  }
}

async function idleQueuePhase(ctx) {
  const { profile, project, model } = ctx;
  const file = path.join(project, "queued-attachment.txt");
  fs.writeFileSync(file, ATTACHMENT);
  ctx.app = await open(profile, project);
  const { page } = ctx.app;
  await turn(page, model, () => submitTurn(page, "IDLE-QUEUE-SETUP"), "setup turn");
  await typeAndSend(page, `/goal ${GOAL}`);
  await until("the native goal reaches the model", () => model.agent().some((request) => request.text.includes(GOAL)));

  await typeAndSend(page, OTHER);
  const queue = page.getByTestId("v4-queue");
  await until("first message is queued", async () => await queue.getAttribute("data-queue-count") === "1");
  await page.locator('[data-testid="v4-composer"] input[type="file"]').first().setInputFiles(file);
  const submit = page.getByTestId("v4-composer-send").first();
  await submit.click();
  await until("the attachment-only message is queued", async () => await queue.getAttribute("data-queue-count") === "2");
  await openZaicodeQueue(page);
  const row = queue.locator("li[data-queue-item-id]").filter({ hasText: OTHER });
  const otherId = await row.getAttribute("data-queue-item-id");
  const attachmentRow = queue.locator("li[data-queue-item-id]").filter({
    has: page.locator('[data-v4-queue-item-attachments="true"]'),
  });
  const attachmentId = await attachmentRow.getAttribute("data-queue-item-id");
  check("the two queued inputs have separate identities", Boolean(otherId && attachmentId && otherId !== attachmentId));

  await stopButton(page).click();
  await until("Stop settles the turn and holds its queue and goal", async () =>
    await queue.getAttribute("data-queue-auto-drain") === "false" &&
    await queue.getAttribute("data-queue-session-paused") === "true" &&
    !(await stopButton(page).isVisible()));
  const goal = storedGoal(profile);

  const send = attachmentRow.locator('[data-queue-action="run_now"]');
  check("the queued attachment has an idle send action", await send.isEnabled({ timeout: 5000 }).catch(() => false));
  if (!(await send.count())) return;
  const received = await turn(page, model, () => send.click({ timeout: 5000 }), "send the selected attachment");
  check("exactly one turn receives the attachment", received.filter((request) => request.text.includes(ATTACHMENT)).length === 1);
  check("the selected item leaves the queue and the other item stays",
    await queue.getAttribute("data-queue-count") === "1" &&
    await row.getAttribute("data-queue-item-id") === otherId && !(await attachmentRow.count()));
  const after = storedGoal(profile);
  check("the other input is held and the same session goal stays paused",
    await queue.getAttribute("data-queue-auto-drain") === "false" &&
    await queue.getAttribute("data-queue-session-paused") === "true" &&
    goal?.status === "paused" && after?.status === "paused" && goal.target_id === after.target_id &&
    !model.agent().some((request) => request.text.includes(OTHER)));
}

module.exports = { idleQueuePhase, idleQueueScript };
