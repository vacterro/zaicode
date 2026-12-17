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

/**
 * The first match a real pointer can press at its centre. A fresh profile's
 * header keeps an aria-hidden, pointer-events-none duplicate of the "New task"
 * button in a zero-width overlay: Playwright's isVisible() still accepts it
 * because its own box is 28x28, and the click then lands on whatever covers
 * that point (the working meter). One hit test tells the two apart.
 */
async function clickableAtCenter(locator) {
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (!(await candidate.isVisible().catch(() => false))) continue;
    const real = await candidate
      .evaluate((node) => {
        if (node.closest('[aria-hidden="true"]')) return false;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(node);
        if (style.pointerEvents === "none" || style.visibility === "hidden") return false;
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return Boolean(hit && (hit === node || node.contains(hit) || hit.contains(node)));
      })
      .catch(() => false);
    if (real) return candidate;
  }
  return null;
}

/**
 * Unfolds the waiting messages when the composer shows only their one-line summary.
 * The line goes away with the last waiting message, which can happen at any moment here.
 */
async function openZaicodeQueue(page) {
  const folded = page.locator("[data-testid='zaicode-queue-summary'][aria-expanded='false']").first();
  if (!(await folded.isVisible().catch(() => false))) return;
  await folded.click({ timeout: 10_000 }).catch(async (error) => {
    if (await folded.isVisible().catch(() => false)) throw error;
  });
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

/**
 * A fresh profile speaks the language of the machine. A check that reads words
 * off the screen says so here; the choice is kept for the restarts after it,
 * which then start in English without a reload: a reloaded window is not a fresh
 * start, and the crash resume, for one, rightly does nothing after a reload.
 */
async function readZaicodeInEnglish(page) {
  const already = await page.evaluate(() => localStorage.getItem("zcode-locale-preference") === "en-US");
  if (already) return;
  await page.evaluate(() => localStorage.setItem("zcode-locale-preference", "en-US"));
  await page.reload();
  await page.waitForFunction(() => Boolean(document.querySelector('[data-workspace-shell="true"]')), null, {
    timeout: 120_000,
  });
  await page.waitForTimeout(1_500);
}

/** The Director's report names its campaign under "Technical details": open that fold and read it there. */
async function showReportedCampaign(scope, autopilotId) {
  const report = scope.getByTestId("ai-director-report");
  const id = report.getByText(autopilotId).first();
  await id.waitFor({ state: "attached", timeout: 90_000 });
  if (!(await id.isVisible())) await report.locator("details > summary").first().click({ timeout: 15_000 });
  await id.waitFor({ timeout: 15_000 });
}

module.exports = {
  clickableAtCenter,
  openZaicodeAutomation,
  openZaicodeDirector,
  openZaicodeQueue,
  readZaicodeInEnglish,
  showReportedCampaign,
  zaicodeSidebarEntry,
};
