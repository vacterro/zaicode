/**
 * T-802: finds a control wherever the layout put it.
 *
 * A fresh profile starts on the Simple level, where the rarer lines of the
 * sidebar stand inside its "More" group. A check that looks for such a line
 * opens the group the way an operator would; on the Expert level, or on an
 * older build, the line is on the bar and nothing is opened.
 */

const ENTRY_TIMEOUT_MS = 60_000;

/**
 * A line of the sidebar menu, on the bar or inside one of its groups.
 * Resolves to a locator that can be clicked at once. With `optional` a line
 * that is nowhere gives null instead of an error.
 */
async function zaicodeSidebarEntry(page, testId, { optional = false, timeout = ENTRY_TIMEOUT_MS } = {}) {
  const entry = page.getByTestId(testId).first();
  const shown = () => entry.isVisible().catch(() => false);
  const block = page.locator("[data-zaicode-nav-block]");
  const until = Date.now() + (optional ? 3_000 : timeout);
  for (;;) {
    if (await shown()) return entry;
    const groups = block.locator("[data-zaicode-layout-group]");
    const count = await groups.count();
    for (let index = 0; index < count; index += 1) {
      const group = groups.nth(index);
      if ((await group.getAttribute("aria-expanded").catch(() => null)) === "true") continue;
      await group.click({ timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(400);
      if (await shown()) return entry;
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
    }
    if (Date.now() > until) {
      if (optional) return null;
      throw new Error(`the sidebar has no "${testId}" line, on the bar or in a group`);
    }
    await page.waitForTimeout(500);
  }
}

/** Opens the AI Director page; from the plain chat that takes the ZAICODE line first. */
async function openZaicodeDirector(page) {
  let entry = await zaicodeSidebarEntry(page, "zaicode-sidebar-ai-director", { optional: true });
  if (!entry) {
    await (await zaicodeSidebarEntry(page, "zaicode-sidebar-open")).click({ timeout: 15_000 });
    entry = await zaicodeSidebarEntry(page, "zaicode-sidebar-ai-director");
  }
  // A status card in the corner can cover the line and take the click.
  const closers = page.locator("[data-zaicode-toast-close]");
  for (let left = await closers.count(); left > 0; left -= 1) {
    await closers.first().click({ timeout: 2_000 }).catch(() => undefined);
  }
  await entry.click({ timeout: 30_000 });
}

/** Unfolds the waiting messages when the composer shows only their one-line summary. */
async function openZaicodeQueue(page) {
  const summary = page.locator("[data-testid='zaicode-queue-summary']").first();
  if (!(await summary.isVisible().catch(() => false))) return;
  if ((await summary.getAttribute("aria-expanded")) !== "true") await summary.click({ timeout: 10_000 });
}

/** Opens the "Auto · Done" panel of the sidebar, where the AUTO and REV switches are. */
async function openZaicodeAutomation(page) {
  const controls = page.locator("[data-zaicode-automation-controls]").first();
  if (await controls.isVisible().catch(() => false)) return;
  const status = page.locator("[data-zaicode-status-button]").first();
  await status.waitFor({ state: "visible", timeout: ENTRY_TIMEOUT_MS });
  await status.click({ timeout: 10_000 });
  await controls.waitFor({ state: "visible", timeout: 10_000 });
}

module.exports = { openZaicodeAutomation, openZaicodeDirector, openZaicodeQueue, zaicodeSidebarEntry };
