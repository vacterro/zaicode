// What an operator does around the Director in the packaged app, for the live drivers.
const assert = require("node:assert/strict");
const path = require("node:path");
const { openZaicodeDirector, zaicodeSidebarEntry } = require("./zaicode-surface.cjs");

/** The ZAICODE workspace page, where the queue's Autopilot button is. */
async function openZaicodePage(page) {
  await (await zaicodeSidebarEntry(page, "zaicode-sidebar-open")).click({ timeout: 15_000 });
}

/** The queue's stored Autopilot setting: "0" is off, null is the shipped default (on). */
function storedAutopilot(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(profile, ".zaicode", "v2", "tasks-index.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT value FROM zaicode_settings WHERE key = 'auto_run'").get()?.value ?? null;
  } finally {
    db.close();
  }
}

/** Switches the queue's Autopilot off by its own button and proves the Host stored it. */
async function switchAutopilotOff(page, profile) {
  await openZaicodePage(page);
  const button = (state) => page.getByRole("button", { name: `Autopilot: ${state}`, exact: true }).first();
  // The page draws "off" until the Host has answered, so wait for the shipped "on".
  await button("on").waitFor({ timeout: 60_000 });
  await button("on").click();
  await button("off").waitFor({ timeout: 20_000 });
  assert.equal(storedAutopilot(profile), "0", "the Host stored Autopilot: off");
}

/** The Director's model field once its list is loaded, whatever page was open before. */
async function openDirectorModelField(page) {
  await openZaicodeDirector(page);
  const field = page.getByTestId("ai-director-model");
  await field.waitFor({ state: "visible", timeout: 60_000 });
  await field.locator("option").nth(1).waitFor({ state: "attached", timeout: 60_000 });
  return field;
}

module.exports = { openDirectorModelField, openZaicodePage, storedAutopilot, switchAutopilotOff };
