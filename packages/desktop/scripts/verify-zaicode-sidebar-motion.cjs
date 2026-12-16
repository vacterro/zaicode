// T-587 / SRC-430 packaged sidebar acceptance: geometry stability and calm motion.
//
//   node packages/desktop/scripts/verify-zaicode-sidebar-motion.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE] [--projects N] [--samples N]
//
// T-577 retired the structural shift (a task-list loading hint rendered in flow
// under an expanded project pushed every following row). T-584 retired the
// per-second decoration motion (every highlight rule and the working icon
// defaulted keepMoving:true, so a stored `projectWorking` rule strobed the whole
// row inside the calm interface).
//
// This gate drives the PACKAGED app on a throw-away profile and measures the
// facts the Happy-DOM tests cannot: real getBoundingClientRect()/scrollTop over
// time on a long sidebar, and whether any animation is actually running inside
// project rows while `html.zaicode-no-motion` is on. It also proves the one-time
// migration (`zaicode-lights-keep-moving-v2`) runs once, keeps an explicit
// opt-in afterwards, and is what a legacy store gets instead of the old default.
//
// It prints a JSON report; it never talks to a provider and never touches the
// operator's profile.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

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
  option("--receipt") ?? path.join(path.dirname(path.dirname(executablePath)), "sidebar-motion-receipt.json");
const projectCount = Number(option("--projects") ?? 34);
const sampleCount = Number(option("--samples") ?? 12);

/** Kills only the process tree this script started, never by image name. */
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

/** The legacy store an operator has today: every rule and the icon keepMoving:true. */
const LEGACY_LIGHTS = {
  highlights: Object.fromEntries(
    [
      "sessionTests",
      "projectTests",
      "sessionWorking",
      "sessionWaiting",
      "sessionOpen",
      "projectWorking",
      "projectWaiting",
      "headerWorking",
      "meterPrepared",
    ].map((id) => [id, { enabled: true, keepMoving: true }]),
  ),
  working: { keepMoving: true, size: 60 },
};

const CALM_PREFS = { noMotion: true, noDim: true, noHoverPopups: false };

async function launch(executablePath, profile, env) {
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, ...QUIET_LAUNCH_ARGS],
    cwd: profile,
    env,
    timeout: 90_000,
  });
  const requiet = installQuietWindows(app);
  let page;
  const deadline = Date.now() + 90_000;
  while (!page && Date.now() < deadline) {
    page = app
      .windows()
      .find((window) => !window.isClosed() && window.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(400);
  }
  assert.ok(page, "the packaged app opens its main window");
  await page.waitForFunction(
    () =>
      document.body.innerText.trim().length > 100 &&
      !document.body.innerText.includes("ZAICODE will open when preparation finishes"),
    null,
    { timeout: 120_000 },
  );
  await page.waitForFunction(() => Boolean(document.querySelector('[data-workspace-shell="true"]')), null, {
    timeout: 90_000,
  });
  return { app, page, requiet };
}

/** Read the store straight from the renderer, the same keys the product writes. */
async function readStores(page) {
  return page.evaluate(() => {
    const raw = (key) => {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    };
    const lights = JSON.parse(raw("zaicode-lights-v1") ?? "null");
    const prefs = JSON.parse(raw("zaicode-ui-prefs-v1") ?? "null");
    return {
      marker: raw("zaicode-lights-keep-moving-v2"),
      calmClass: document.documentElement.classList.contains("zaicode-no-motion"),
      noMotion: prefs ? prefs.noMotion : null,
      keepMoving: lights
        ? {
            rules: Object.fromEntries(
              Object.entries(lights.highlights ?? {}).map(([id, rule]) => [id, rule?.keepMoving]),
            ),
            working: lights.working?.keepMoving,
          }
        : null,
    };
  });
}

/** Geometry of every project row, plus the sidebar scroller, sampled over time. */
async function sampleGeometry(page, samples, intervalMs) {
  return page.evaluate(
    async ({ samples: count, intervalMs: wait }) => {
      const rows = () => [...document.querySelectorAll('[data-testid^="workspace-item"]')];
      const scroller = () => {
        const row = rows()[0];
        let node = row?.parentElement ?? null;
        while (node && node !== document.body) {
          if (node.scrollHeight > node.clientHeight + 4) return node;
          node = node.parentElement;
        }
        return null;
      };
      const frames = [];
      for (let index = 0; index < count; index += 1) {
        const now = performance.now();
        const box = scroller();
        frames.push({
          at: Math.round(now),
          scrollTop: box ? Math.round(box.scrollTop * 100) / 100 : null,
          rows: rows()
            .slice(0, 60)
            .map((row) => {
              const rect = row.getBoundingClientRect();
              return { top: Math.round(rect.top * 100) / 100, height: Math.round(rect.height * 100) / 100 };
            }),
        });
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      return frames;
    },
    { samples, intervalMs },
  );
}

/** Running animations inside project rows, with the selectors that own them. */
async function rowAnimations(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid^="workspace-item"]')];
    const inRow = (node) => rows.some((row) => row === node || row.contains(node));
    const describe = (animation) => {
      const effect = animation.effect;
      const target = effect && "target" in effect ? effect.target : null;
      return {
        name: animation.animationName ?? String(animation.id ?? ""),
        target: target ? target.tagName.toLowerCase() : null,
        keep:
          target instanceof Element
            ? Boolean(target.closest("[data-zh-keep],[data-zw-keep]"))
            : false,
      };
    };
    const all = typeof document.getAnimations === "function" ? document.getAnimations() : [];
    const running = all.filter((animation) => animation.playState === "running");
    return {
      keepAttributes: document.querySelectorAll("[data-zh-keep],[data-zw-keep]").length,
      loadingTotal: document.querySelectorAll("[data-zaicode-task-list-loading]").length,
      loadingInRowZone: document.querySelectorAll(
        "[data-zaicode-row-zone] [data-zaicode-task-list-loading]",
      ).length,
      runningTotal: running.length,
      runningInRows: running
        .filter((animation) => {
          const effect = animation.effect;
          const target = effect && "target" in effect ? effect.target : null;
          return target instanceof Element && inRow(target);
        })
        .map(describe),
    };
  });
}

/** CSS-level control: the documented per-rule opt-in still animates under calm. */
async function cssOptInProbe(page) {
  return page.evaluate(async () => {
    const host = document.querySelector('[data-workspace-sidebar-panel="true"]') ?? document.body;
    const make = (keep) => {
      const node = document.createElement("span");
      node.setAttribute("data-zh", "projectWorking");
      node.setAttribute("data-zh-shape", "underline");
      // What zaicodeHighlightAttrs emits for a rule with an effect.
      node.style.setProperty("--zh-anim", "zh-strobe 0.2s linear infinite");
      if (keep) node.setAttribute("data-zh-keep", "");
      node.style.display = "inline-block";
      node.style.width = "10px";
      node.style.height = "10px";
      host.appendChild(node);
      return node;
    };
    const withKeep = make(true);
    const withoutKeep = make(false);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const count = (node) => {
      const list = typeof node.getAnimations === "function" ? node.getAnimations() : [];
      return list.filter((animation) => animation.playState === "running").length;
    };
    const result = { keepAnimations: count(withKeep), plainAnimations: count(withoutKeep) };
    withKeep.remove();
    withoutKeep.remove();
    return result;
  });
}

function maxDelta(frames, key) {
  const values = frames.map((frame) => frame[key]).filter((value) => value !== null);
  if (values.length < 2) return 0;
  return Math.round((Math.max(...values) - Math.min(...values)) * 100) / 100;
}

function maxRowDelta(frames) {
  const width = Math.min(...frames.map((frame) => frame.rows.length));
  let worst = 0;
  for (let index = 0; index < width; index += 1) {
    const tops = frames.map((frame) => frame.rows[index].top);
    worst = Math.max(worst, Math.max(...tops) - Math.min(...tops));
  }
  return Math.round(worst * 100) / 100;
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-sidebar-motion-"));
  fs.writeFileSync(
    path.join(profile, "zaicode-engines.json"),
    JSON.stringify({ keepWindowsRolling: false }),
  );
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE sidebar ${path.basename(profile)}`,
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
    ZCODE_DESKTOP_SKIP_MACHINE_STATE: "1",
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key))
      delete env[key];
  }
  delete env.ZAICODE_INSTALL_ROOT;

  const report = {
    schema: "zaicode-sidebar-motion/1",
    at: new Date().toISOString(),
    executable: executablePath,
    profile,
    fixtureOnly: true,
    inferenceRequested: false,
    projectsRequested: projectCount,
    projectsSeen: 0,
    checks: {},
    errors: [],
  };
  let app = null;
  let child = null;
  try {
    const started = await launch(executablePath, profile, env);
    app = started.app;
    child = app.process();
    const page = started.page;
    page.on("pageerror", (error) => report.errors.push(String(error?.stack ?? error).slice(0, 400)));

    // A: the operator's calm switch plus a legacy (all keepMoving:true) store,
    // exactly what the live profile carries. Reload so the store reads it.
    await page.evaluate(
      ({ lights, prefs }) => {
        localStorage.setItem("zaicode-lights-v1", JSON.stringify(lights));
        localStorage.setItem("zaicode-ui-prefs-v1", JSON.stringify(prefs));
        localStorage.removeItem("zaicode-lights-keep-moving-v2");
      },
      { lights: LEGACY_LIGHTS, prefs: CALM_PREFS },
    );
    await page.reload();
    await page.waitForFunction(() => Boolean(document.querySelector('[data-workspace-shell="true"]')), null, {
      timeout: 90_000,
    });
    await page.waitForFunction(
      () => localStorage.getItem("zaicode-lights-keep-moving-v2") !== null,
      null,
      { timeout: 30_000 },
    );
    const migrated = await readStores(page);
    assert.equal(migrated.marker, "1", "the one-time migration marker is written");
    assert.equal(migrated.calmClass, true, "the calm interface class is on");
    assert.deepEqual(
      Object.values(migrated.keepMoving.rules).filter((value) => value !== false),
      [],
      "every stored rule is retired",
    );
    assert.equal(migrated.keepMoving.working, false, "the working icon is retired");
    report.checks.migration = migrated;

    // Long sidebar: add real projects through the visible UI (the dialog is the only stub).
    const addProject = async (index) => {
      const folder = path.join(profile, `sidebar-project-${String(index).padStart(2, "0")}`);
      fs.mkdirSync(folder, { recursive: true });
      await app.evaluate(({ dialog }, target) => {
        dialog.__sidebarOriginal = dialog.showOpenDialog;
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
      }, folder);
      try {
        await page.getByTestId("project-add").click({ timeout: 10_000 });
        await page.getByRole("menuitem", { name: "Open folder", exact: true }).click({ timeout: 10_000 });
        await page
          .locator('[data-testid^="workspace-item"]')
          .filter({ hasText: `sidebar-project-${String(index).padStart(2, "0")}` })
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
      } finally {
        await app.evaluate(({ dialog }) => {
          dialog.showOpenDialog = dialog.__sidebarOriginal;
          delete dialog.__sidebarOriginal;
        });
      }
    };
    const addStarted = Date.now();
    for (let index = 0; index < projectCount; index += 1) {
      if (Date.now() - addStarted > 240_000) break;
      await addProject(index).catch((error) => report.errors.push(`add project ${index}: ${error.message}`));
    }
    report.projectsSeen = await page.locator('[data-testid^="workspace-item"]').count();
    assert.ok(report.projectsSeen >= 3, `the sidebar holds the fixture projects (${report.projectsSeen})`);

    // Expand one project so a task list is in the DOM while geometry is sampled.
    await page.locator('[data-testid^="workspace-item"]').first().click();
    await sleep(800);

    // B: calm motion on the real rows -- no keep attribute, no running animation.
    const motion = await rowAnimations(page);
    assert.equal(motion.keepAttributes, 0, "no highlight keeps moving under calm");
    assert.deepEqual(
      motion.runningInRows.filter((animation) => animation.keep),
      [],
      "no keep-marked animation runs inside project rows",
    );
    report.checks.motion = motion;
    report.checks.cssOptIn = await cssOptInProbe(page);
    assert.ok(report.checks.cssOptIn.keepAnimations >= 1, "an explicit keep-moving rule still animates");
    report.checks.structure = {
      loadingTotal: motion.loadingTotal,
      loadingInRowZone: motion.loadingInRowZone,
    };
    // The T-577 rule: the only loading indicator lives in the row's fixed zone.
    assert.equal(
      motion.loadingTotal,
      motion.loadingInRowZone,
      "every task-list loading indicator sits in the fixed row zone",
    );

    // C: geometry while the sidebar sits still -- every project header keeps its top.
    const still = await sampleGeometry(page, sampleCount, 150);
    const stillRows = maxRowDelta(still);
    const stillScroll = maxDelta(still, "scrollTop");
    assert.ok(stillRows <= 0.5, `project rows hold still (max delta ${stillRows}px)`);
    assert.ok(stillScroll <= 0.5, `scroll position holds (max delta ${stillScroll}px)`);
    report.checks.still = { rowDelta: stillRows, scrollDelta: stillScroll, frames: still.length };

    // D: scrolled to the middle, the same must hold.
    await page.evaluate(() => {
      const row = document.querySelector('[data-testid^="workspace-item"]');
      let node = row?.parentElement ?? null;
      while (node && node !== document.body) {
        if (node.scrollHeight > node.clientHeight + 4) {
          node.scrollTop = Math.floor((node.scrollHeight - node.clientHeight) / 2);
          return;
        }
        node = node.parentElement;
      }
    });
    await sleep(500);
    const middle = await sampleGeometry(page, sampleCount, 150);
    const middleRows = maxRowDelta(middle);
    const middleScroll = maxDelta(middle, "scrollTop");
    assert.ok(middleRows <= 0.5, `rows hold still at mid-scroll (max delta ${middleRows}px)`);
    assert.ok(middleScroll <= 0.5, `mid-scroll stays put (max delta ${middleScroll}px)`);
    report.checks.midScroll = { rowDelta: middleRows, scrollDelta: middleScroll, frames: middle.length };

    // E: after the marker, a deliberate opt-in survives a reload. The write and the
    // navigation happen in ONE task: a store persist tick between them would copy the
    // in-memory (retired) rule back over the edited JSON and make this race, not a defect.
    await page.evaluate(() => {
      const lights = JSON.parse(localStorage.getItem("zaicode-lights-v1"));
      lights.highlights.sessionOpen = { ...lights.highlights.sessionOpen, keepMoving: true };
      localStorage.setItem("zaicode-lights-v1", JSON.stringify(lights));
      location.reload();
    });
    await page.waitForFunction(() => Boolean(document.querySelector('[data-workspace-shell="true"]')), null, {
      timeout: 90_000,
    });
    const deliberate = await readStores(page);
    assert.equal(
      deliberate.keepMoving.rules.sessionOpen,
      true,
      "a deliberate keep-moving tick survives after the marker",
    );
    report.checks.optInSurvives = deliberate.keepMoving.rules;

    // F: reopening the app must not resurrect the retired defaults.
    await app.close();
    app = null;
    const reopened = await launch(executablePath, profile, env);
    app = reopened.app;
    child = app.process();
    await sleep(1500);
    const afterRestart = await readStores(reopened.page);
    assert.equal(afterRestart.marker, "1", "the marker survives a restart");
    assert.equal(afterRestart.calmClass, true, "calm survives a restart");
    assert.equal(afterRestart.keepMoving.working, false, "the icon default is not resurrected");
    assert.equal(
      afterRestart.keepMoving.rules.projectWorking,
      false,
      "the retired projectWorking default is not resurrected",
    );
    assert.equal(
      afterRestart.keepMoving.rules.sessionOpen,
      true,
      "the deliberate tick is still there after a restart",
    );
    report.checks.restart = afterRestart.keepMoving;
    if (outDir) await reopened.page.screenshot({ path: path.join(outDir, "sidebar-motion.png") });
    assert.deepEqual(report.errors, [], "no renderer exceptions");

    report.ok = true;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `PASS sidebar motion: ${report.projectsSeen} projects, migration once, 0 keep attrs, ` +
        `rows still <= ${stillRows}px / mid-scroll <= ${middleRows}px, opt-in + restart kept -> ${receiptPath}`,
    );
  } catch (error) {
    if (outDir && app) {
      const page = app.windows().find((window) => !window.isClosed());
      if (page)
        await page.screenshot({ path: path.join(outDir, "sidebar-motion-failed.png") }).catch(() => undefined);
    }
    report.ok = false;
    report.failure = String(error?.message ?? error);
    try {
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
      fs.writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
    } catch {
      // the receipt is evidence, not the verdict
    }
    console.error(`FAIL sidebar motion: ${report.failure}`);
    if (report.errors.length) console.error(report.errors.slice(0, 5).join("\n"));
    process.exitCode = 1;
  } finally {
    if (app) {
      await Promise.race([app.close().catch(() => undefined), sleep(15_000)]);
      if (child && child.exitCode === null) killTree(child.pid);
    }
    const resolvedBase = path.resolve(tempBase);
    const resolvedProfile = path.resolve(profile);
    if (resolvedProfile.startsWith(`${resolvedBase}${path.sep}`)) {
      fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
