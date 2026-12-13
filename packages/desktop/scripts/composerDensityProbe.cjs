// T-414 composer density acceptance probe: real packaged UI, measured rects.
//
//   node packages/desktop/scripts/composerDensityProbe.cjs <ZAICODE.exe> <outDir> [label]
//
// T414_WORKSPACE selects the opened project (defaults to a throw-away profile dir).
// T414_MODES is a comma-separated list of strip modes to measure (full,compact);
// each mode is measured over the whole width matrix.
//
// SILENT BY CONTRACT. This runs while the operator is using the machine, so it
// never shows a window: every window is moved off-screen, dropped from the
// taskbar and made non-focusable before anything is measured, and Chromium is
// told not to throttle the off-screen renderer (otherwise the rAF-based density
// decision would be measured half-applied). Measurements are viewport-relative
// DOM rects, so an off-screen window yields the same numbers as an on-screen one
// — see quiet-electron.cjs, the single implementation every packaged-UI script
// in this folder shares.
//
// The measurement scope is the ENTIRE composer control surface below the text
// area: the SAIPEN strip and the composer toolbar together. Measuring only the
// toolbar band hid the strip's own rows, which is exactly the excess vertical
// fragmentation the operator reported.
//
// Consumed by packages/ui/test/composerDensityGeometry.test.ts via
// COMPOSER_GEOMETRY_JSON (+ COMPOSER_BASELINE_JSON for the before/after gate).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exe = process.argv[2];
const outDir = process.argv[3] || path.join(os.tmpdir(), "composer-geom");
const label = process.argv[4] || "probe";
const WIDTHS = (process.env.T414_WIDTHS || "320,400,480,640,800,1024,1280")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
const MODES = (process.env.T414_MODES || "full,compact")
  .split(",")
  .map((value) => value.trim())
  .filter((value) => value === "full" || value === "compact");
/** How long one width is watched for a late change of rows (T-811). */
const STABILITY_MS = Number(process.env.T414_STABILITY_MS || 6000);
fs.mkdirSync(outDir, { recursive: true });
const tempBase = os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t414-"));
const workspacePath = process.env.T414_WORKSPACE || path.join(profile, "project");
fs.mkdirSync(workspacePath, { recursive: true });
if (!process.env.T414_WORKSPACE) {
  // The SAIPEN strip is half of what is measured, and it belongs to a SAIPEN project.
  fs.mkdirSync(path.join(workspacePath, ".saipen"), { recursive: true });
  fs.writeFileSync(
    path.join(workspacePath, ".saipen", "STATE.md"),
    "phase: IMPLEMENT\ntask: T-001 measure the message box\nnext_action: PHASE IMPLEMENT T-001\n",
  );
  fs.writeFileSync(path.join(workspacePath, ".saipen", "MANIFEST.json"), '{"schema_version":1}');
}

// T-826: a fresh profile has no model and stops at the sign-in screen, where there is no
// composer to measure. A local entry with nothing behind it opens the workspace; the
// probe never sends a message.
const stubModel = {
  id: "stub-model",
  name: "Claude Opus 5.5",
  attachment: true,
  tool_call: true,
  limit: { context: 200000, output: 8192 },
  modalities: { input: ["text", "image"], output: ["text"] },
  kinds: ["openai-compatible"],
  defaultKind: "openai-compatible",
};
fs.mkdirSync(path.join(profile, ".zaicode", "v2"), { recursive: true });
fs.writeFileSync(
  path.join(profile, ".zaicode", "v2", "config.json"),
  JSON.stringify({
    provider: {
      stub: {
        id: "stub",
        name: "Stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: "http://127.0.0.1:9/v1", apiKey: "stub" },
        models: { "stub-model": stubModel },
      },
    },
  }),
);

const PROBE = () => {
  const r2 = (v) => Math.round(v * 100) / 100;
  const rect = (el) => {
    const b = el.getBoundingClientRect();
    return {
      x: r2(b.x), y: r2(b.y), w: r2(b.width), h: r2(b.height),
      top: r2(b.top), bottom: r2(b.bottom), left: r2(b.left), right: r2(b.right),
    };
  };
  const toolbar = document.querySelector("[data-zaicode-composer-toolbar]");
  const strip = document.querySelector("[data-zaicode-saipen-strip]");
  let shell = null;
  if (toolbar) {
    let node = toolbar.parentElement;
    while (node && !(node.className && String(node.className).includes("rounded-2xl"))) node = node.parentElement;
    shell = node;
  }
  const result = {
    found: { toolbar: Boolean(toolbar), strip: Boolean(strip), shell: Boolean(shell) },
    toolbar: toolbar ? rect(toolbar) : null,
    strip: strip ? rect(strip) : null,
    shell: shell ? rect(shell) : null,
    surface: null,
    rows: [],
    controls: 0,
    overlap: [],
    emptyRows: 0,
    rowGaps: [],
    composerHeight: shell ? r2(shell.getBoundingClientRect().height) : null,
  };
  if (!toolbar) return result;

  // The measured surface starts at the first control surface block (strip when
  // present, else the toolbar) and ends at the toolbar's bottom edge.
  const surfaceTop = strip ? strip.getBoundingClientRect().top : toolbar.getBoundingClientRect().top;
  const surfaceBottom = toolbar.getBoundingClientRect().bottom;
  result.surface = {
    top: r2(surfaceTop),
    bottom: r2(surfaceBottom),
    height: r2(surfaceBottom - surfaceTop),
  };
  const scope = shell || toolbar;
  const nodes = Array.from(
    scope.querySelectorAll("button,[role=button],input,select,textarea,a[href],[data-composer-collapse-priority]"),
  ).filter((el) => {
    const b = el.getBoundingClientRect();
    if (b.width <= 0 || b.height <= 0) return false;
    // Inside the whole control surface, not just the toolbar band. By its centre: in the
    // one-line composer Send is taller than the line it stands on.
    const centre = (b.top + b.bottom) / 2;
    return centre >= surfaceTop && centre <= surfaceBottom;
  });
  const items = nodes.map((el) => ({
    el,
    box: rect(el),
    // The primary action is told by its test id: its name follows the interface language.
    label: (/^v4-(?:composer-)?(send|stop)$/.exec(el.dataset.testid || "")?.[1] || el.getAttribute("aria-label") || el.textContent || el.tagName).trim().replace(/\s+/g, " ").slice(0, 22),
  }));
  result.controls = items.length;
  const sorted = [...items].sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left);
  const tol = Math.max(4, Math.min(...sorted.map((i) => i.box.h)) / 2);
  const clusters = [];
  for (const item of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(item.box.top - last.top) <= tol) last.items.push(item);
    else clusters.push({ top: item.box.top, items: [item] });
  }
  const surfaceWidth = Math.max(toolbar.getBoundingClientRect().width, strip ? strip.getBoundingClientRect().width : 0);
  result.rows = clusters.map((cluster) => {
    const left = Math.min(...cluster.items.map((i) => i.box.left));
    const right = Math.max(...cluster.items.map((i) => i.box.right));
    const top = Math.min(...cluster.items.map((i) => i.box.top));
    const bottom = Math.max(...cluster.items.map((i) => i.box.bottom));
    return {
      controls: cluster.items.length,
      labels: cluster.items.map((i) => i.label),
      left: r2(left), right: r2(right), top: r2(top),
      occupied: r2(right - left),
      height: r2(bottom - top),
      free: r2(surfaceWidth - (right - left)),
      occupancy: r2((right - left) / Math.max(1, surfaceWidth)),
    };
  });
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i].box;
      const b = items[j].box;
      const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ix > 1 && iy > 1 && !items[i].el.contains(items[j].el) && !items[j].el.contains(items[i].el)) {
        result.overlap.push({ a: items[i].label, b: items[j].label, ix: r2(ix), iy: r2(iy) });
      }
    }
  }
  result.emptyRows = result.rows.filter((row) => row.occupancy < 0.2 && row.controls > 0).length;
  result.rowGaps = result.rows
    .slice(1)
    .map((row, index) => r2(row.top - result.rows[index].bottom));
  // T-414: which density level the policy converged to, and whether the short
  // forms are the ones actually drawn. Both are needed to prove the labelled
  // layout came back where the width allowed it.
  if (shell) {
    result.density = {
      level: shell.dataset.composerDensity ?? null,
      modes: shell.dataset.composerDensityModes ?? null,
      notes: shell.dataset.composerDensityNotes ?? null,
      actions: shell.dataset.composerDensityActions ?? null,
      phase: shell.dataset.composerDensityPhase ?? null,
      shortModeVisible: Array.from(
        shell.querySelectorAll("[data-zaicode-mode-short]"),
      ).some((el) => el.getBoundingClientRect().width > 0),
      shortActionVisible: Array.from(
        shell.querySelectorAll("[data-zaicode-action-short]"),
      ).some((el) => el.getBoundingClientRect().width > 0),
      actionWordVisible: Array.from(
        shell.querySelectorAll("[data-zaicode-action-word]"),
      ).some((el) => el.getBoundingClientRect().width > 0),
    };
  }
  return result;
};

const scrollToComposer = () => {
  const toolbar = document.querySelector("[data-zaicode-composer-toolbar]");
  if (toolbar) toolbar.scrollIntoView({ block: "end" });
};

/**
 * T-414 stress axis: real labels are not fixed-width. A localized or long model
 * name grows the very spans the density policy squeezes, and a layout that only
 * fits its English strings is not a layout. This rewrites those spans in place
 * (textContent, which the hook's MutationObserver already watches), so the
 * policy re-measures against the grown text the same way it would on a real
 * locale change.
 */
const STRESS_TEXT = () => {
  const long = "ANTHROPIC-CLAUDE-SONNET-4-5-DETAILED-REASONING-PREVIEW";
  const grow = {
    "[data-zaicode-mode-word]": long,
    "[data-zaicode-action-word]": "ÜBERSPRINGEN-WEITER",
    "[data-zaicode-slot-word]": "◈ HAUPTSITZUNG",
    "[data-zaicode-phase-word]": "AUSFÜHRUNG",
  };
  const saved = [];
  for (const [selector, text] of Object.entries(grow)) {
    Array.from(document.querySelectorAll(selector)).forEach((el, at) => {
      saved.push({ selector, at, text: el.textContent });
      el.textContent = text;
    });
  }
  return saved;
};

const RESTORE_TEXT = (saved) => {
  for (const entry of saved) {
    const el = document.querySelectorAll(entry.selector)[entry.at];
    if (el) el.textContent = entry.text;
  }
};

async function until(check, ms, what) {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    const value = await check();
    if (value) return value;
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function main() {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE T414 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    // Set by the launcher for the real app; it decides which settings folder is read.
    ZCODE_ZAICODE_MODE: "1",
    // Without these the app finds the operator's own ~/.zaicode beside the throw-away one.
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
  };
  delete env.TZ;
  const app = await _electron.launch({
    executablePath: exe,
    args: [
      `--user-data-dir=${profile}`,
      `--open-workspace=${workspacePath}`,
      // Off-screen windows are "occluded" to Chromium, which throttles rAF and
      // timers to about 1 Hz; the density hook coalesces into a rAF, so a
      // throttled renderer would measure a half-applied layout.
      ...QUIET_LAUNCH_ARGS,
    ],
    env,
    timeout: 120000,
  });

  /**
   * T-414: this probe runs while someone is working, so it must never take the
   * screen. See quiet-electron.cjs: focusable windows go off-screen, unfocusable
   * and out of the taskbar; the measurements are viewport-relative DOM rects,
   * which do not depend on where the window sits.
   */
  const requiet = installQuietWindows(app);

  let page;
  const deadline = Date.now() + 90000;
  while (!page && Date.now() < deadline) {
    page = app.windows().find((w) => !w.isClosed() && w.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(500);
  }
  if (!page) throw new Error("no renderer window");
  await requiet();
  await page.waitForFunction(() => document.body.innerText.trim().length > 100, null, { timeout: 300000 });
  const pictured = async (error) => {
    await page.screenshot({ path: path.join(outDir, `${label}-failed.png`) }).catch(() => {});
    throw error;
  };
  // A fresh profile starts on the home page; the message box belongs to a task.
  const openTask = () =>
    until(
      async () => {
        if (await page.locator("[data-zaicode-composer-toolbar]").count()) return true;
        const start = page.locator(
          '[data-testid="v4-new-session"], [data-testid="v4-session-new"], [data-testid="v4-new-task"]',
        );
        if (await start.count()) await start.first().click({ timeout: 5000 }).catch(() => {});
        await sleep(1200);
        return false;
      },
      90000,
      "composer toolbar",
    );
  await openTask().catch(pictured);
  await sleep(3000);

  const setMode = async (mode) => {
    // Drive the real preference store through the compact toggle so the measured
    // DOM is the same DOM a user gets, not a CSS-only approximation.
    await page.evaluate((want) => {
      const store = window.localStorage.getItem("zaicode-composer-prefs-v1");
      const prefs = store ? JSON.parse(store) : {};
      window.localStorage.setItem(
        "zaicode-composer-prefs-v1",
        JSON.stringify({ ...prefs, compact: want === "compact" }),
      );
    }, mode);
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await requiet();
    await page.waitForFunction(() => document.body.innerText.trim().length > 100, null, { timeout: 300000 });
    await openTask();
    await until(
      () =>
        page.evaluate(
          (want) =>
            Boolean(document.querySelector("[data-zaicode-composer-toolbar]")) &&
            Boolean(document.querySelector("[data-zaicode-saipen-strip]")) &&
            Boolean(document.querySelector("[data-zaicode-saipen-strip][data-zaicode-compact]")) ===
              (want === "compact"),
          mode,
        ),
      60000,
      `strip ${mode}`,
    ).catch(pictured);
    await sleep(2000);
  };

  const results = {};
  for (const mode of MODES) {
    await setMode(mode);
    results[mode] = {};
    for (const width of WIDTHS) {
      await app.evaluate(
        async ({ BrowserWindow }, w) => {
          for (const win of BrowserWindow.getAllWindows()) {
            if (win.isDestroyed()) continue;
            win.setSize(w, 900);
            // A resize can put an off-screen window back on a display on some Windows
            // builds: move it away again. Never `setFocusable` here: each call hands
            // the foreground to the operator's next window, once per measured width.
            try {
              win.setPosition(-32000, -32000);
            } catch {
              // ignored: the window may be closing
            }
          }
        },
        width,
      );
      await sleep(1600);
      // Scroll the composer into view without changing its width: the probe reads
      // viewport-relative rects, and a composer below the fold would clip them.
      await page.evaluate(scrollToComposer).catch(() => {});
      await sleep(250);
      results[mode][width] = await page.evaluate(PROBE);
      if (process.env.T414_STRESS_LABELS === "1") {
        // Same width, much longer text: the policy must re-pack rather than clip.
        const saved = await page.evaluate(STRESS_TEXT);
        await sleep(1200);
        await page.evaluate(scrollToComposer).catch(() => {});
        await sleep(200);
        results[mode][width].stressed = await page.evaluate(PROBE);
        await page.evaluate(RESTORE_TEXT, saved).catch(() => {});
        await sleep(400);
      }
      // T-414 stability: samples at the SAME width. A layout that alternated between
      // two levels at a stable width would show different row counts or levels here,
      // which is the "controls oscillate between rows" failure the brief names. The
      // samples are cheap and they are the only honest way to prove convergence on the
      // real app rather than in algebra.
      // T-811: the change came seconds after the resize, while the model list was still
      // being filled, so three samples a second apart caught it only sometimes. Sample
      // densely over the whole window in which a cold start settles, and do not wait for
      // the controls to calm down first: that wait is exactly what the user watches.
      const samples = [{ rows: results[mode][width].rows.length, level: results[mode][width].density?.level }];
      const samplingEnds = Date.now() + STABILITY_MS;
      while (Date.now() < samplingEnds) {
        await sleep(200);
        const sample = await page.evaluate(PROBE);
        samples.push({ rows: sample.rows.length, level: sample.density?.level });
      }
      results[mode][width].stability = samples;
      await page
        .screenshot({ path: path.join(outDir, `${label}-${mode}-${width}.png`) })
        .catch(() => {});
    }
  }
  fs.writeFileSync(path.join(outDir, `${label}-geometry.json`), JSON.stringify(results, null, 1));
  for (const [mode, byWidth] of Object.entries(results)) {
    for (const [w, r] of Object.entries(byWidth)) {
      console.log(
        `[${mode}] width=${w.padStart(4)} shell=${String(r.composerHeight ?? "-").padStart(6)} ` +
          `surface=${String(r.surface?.height ?? "-").padStart(5)} toolbar=${String(r.toolbar?.w ?? "-").padStart(6)} ` +
          `rows=${String(r.rows.length).padStart(2)} controls=${String(r.controls).padStart(2)} ` +
          `empty=${r.emptyRows} overlap=${r.overlap.length} ` +
          `rows=[${r.rows.map((x) => `${x.controls}@${Math.round(x.occupancy * 100)}%`).join(" ")}]`,
      );
    }
  }
  await app.close();
}
main().catch((e) => {
  console.error("PROBE FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
