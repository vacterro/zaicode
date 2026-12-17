// The "blocked" phase of verify-live-session-acceptance.cjs: what the operator can do
// about a blocked SAIPEN goal from the goal chip. The goal is read back from the real
// SAIPEN store, the colours from the window, and nothing here may ask a model.
const path = require("node:path");
const { shutdown } = require("./verify-t427-audit-autopilot.cjs");
const { check, installSaipen, open, until } = require("./live-session-harness.cjs");

const REASON = "waits for a signed build";

/** The goal chip, its popover and the red line, in the window `ctx.app` has now. */
function surface(ctx) {
  const { page } = ctx.app;
  const chip = page.locator("[data-zaicode-saipen-tasks]").first();
  const actions = page.locator("[data-zaicode-saipen-blocker-actions]").first();
  return {
    readiness: (wanted) =>
      until(`the goal chip reads ${wanted}`, async () =>
        (await chip.getAttribute("data-zaicode-readiness").catch(() => null)) === wanted, 30_000),
    look: async () => ({
      lines: await page.locator("[data-zaicode-saipen-notes-band]").getByText(REASON).count(),
      chip: await chip.evaluate((node) => node.style.borderColor),
    }),
    press: async (name) => {
      if (!(await actions.isVisible().catch(() => false))) await chip.click();
      await actions.locator(`[data-zaicode-saipen-${name}]`).click({ timeout: 10_000 });
    },
    show: () => chip.click().then(() => actions.waitFor({ timeout: 10_000 })),
    shot: (name) => page.screenshot({ path: path.join(ctx.profile, `${name}.png`) }),
  };
}

async function blockedPhase(ctx) {
  const { profile, project, model } = ctx;
  const saipen = installSaipen(project);
  saipen("init", "--claude");
  saipen("goal", "set", "Blocked fixture goal");
  saipen("goal", "block", REASON);
  const goal = () => JSON.parse(saipen("json")).goal;
  const { id } = goal();

  ctx.app = await open(profile, project);
  let ui = surface(ctx);
  await ui.readiness("blocked");
  const alarmed = await ui.look();
  check("a new block alarms: coloured chip and a line", alarmed.lines === 1 && alarmed.chip !== "", alarmed);
  await ui.show();
  await ui.shot("1-blocked");
  await ui.press("seen");
  await ui.readiness("idle");
  const seen = await ui.look();
  check("Seen: no line, no colour, the goal stays blocked", seen.lines === 0 && seen.chip === "" && goal().status === "blocked", { ...seen, goal: goal().status });
  await ui.shot("2-seen");

  await shutdown(ctx.app);
  ctx.app = await open(profile, project);
  ui = surface(ctx);
  await ui.readiness("idle");
  check("Seen survives an app restart", (await ui.look()).lines === 0);

  await ui.press("unblock");
  const opened = await until("SAIPEN opens the goal", () => goal().status === "open" && goal(), 20_000);
  check("Unblock: the same goal is open and may continue", opened.id === id && opened.auto === true && opened.blocked === null, { id: opened.id, auto: opened.auto });
  await ui.readiness("pending");

  saipen("goal", "block", REASON);
  await ui.readiness("blocked");
  check("the same reason coming back alarms again", (await ui.look()).lines === 1);

  const dialog = ctx.app.page.getByTestId("confirm-dialog-confirm");
  await ui.press("close");
  await dialog.waitFor({ timeout: 10_000 });
  // The popover lies above a dialog: left open, it covers the question and its buttons.
  const covering = await until("the popover closes", async () => (await ctx.app.page.locator("[data-zaicode-saipen-blocker-actions]").count()) === 0, 3_000).then(() => false, () => true);
  check("Done asks in full view: the popover is closed", !covering);
  await ui.shot("3-confirm");
  await ctx.app.page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached", timeout: 10_000 });
  check("Done asks first: a cancelled question changes nothing", goal().status === "blocked", goal().status);
  await ui.press("close");
  await dialog.click({ timeout: 10_000 });
  const done = await until("SAIPEN closes the goal", () => goal().status === "done" && goal(), 60_000);
  check("Done: the goal is closed as the operator's decision", done.id === id && /closed by the operator in ZAICODE/.test(done.evidence), { closedBy: done.closed_by, evidence: done.evidence });
  await ui.readiness("done");
  check("after Done nothing alarms", (await ui.look()).lines === 0);
  await ui.shot("4-done");
  check("none of it asked a model", model.agent().length === 0, { requests: model.agent().length });
}

module.exports = { blockedPhase };
