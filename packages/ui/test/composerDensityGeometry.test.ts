/**
 * T-414 / SRC-304 — real composer geometry, measured on the packaged app.
 *
 * The brief is explicit that a visual PASS may not come from inspecting source,
 * so this test consumes measurements produced by the acceptance probe
 * (`packages/desktop/scripts/composerDensityProbe.cjs`) against a built
 * ZAICODE binary and asserts the operator's acceptance criteria on real
 * bounding rectangles.
 *
 * THE PROBE IS SILENT BY DESIGN. It launches the packaged app on a throw-away
 * profile, moves every window off-screen, clears the taskbar entry and makes it
 * non-focusable before measuring, and keeps Chromium from throttling the
 * off-screen renderer. Running the capture therefore never raises a window,
 * never steals focus and never appears in Alt+Tab — which matters because this
 * gate runs while the operator is working. The measurements are
 * viewport-relative DOM rects, so an off-screen window measures exactly the
 * same layout.
 *
 * Run it with a capture already on disk:
 *
 *   COMPOSER_GEOMETRY_JSON=<path to label-geometry.json> \
 *     pnpm --filter @zcode/ui exec node --import tsx --test test/composerDensityGeometry.test.ts
 *
 * Producing a capture (silent):
 *
 *   node packages/desktop/scripts/_t414-probe.cjs <ZAICODE.exe> <outDir> after
 *
 * Without the env var the test is skipped, so the ordinary unit suite stays
 * hermetic and fast; the geometry gate is opt-in and belongs to the acceptance
 * step of the ticket.
 *
 * What must hold at every measured width, for both strip modes:
 *  - no two controls overlap (the packaged report's original clipping class);
 *  - the primary action is present and inside the composer on every width;
 *  - the control surface never needs MORE rows than the baseline for that width
 *    (the operator's complaint: extra rows);
 *  - no row is a near-empty strip: a row that carries controls must use a
 *    meaningful share of the width, otherwise the packing left slack behind;
 *  - at ~640px the default surface is strictly denser than the baseline.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface Row {
  controls: number;
  labels: string[];
  left: number;
  right: number;
  top: number;
  occupied: number;
  height: number;
  free: number;
  occupancy: number;
}

interface WidthReading {
  found: { toolbar: boolean; strip: boolean; shell: boolean };
  toolbar: Rect | null;
  strip: Rect | null;
  shell: Rect | null;
  surface: { top: number; bottom: number; height: number } | null;
  rows: Row[];
  controls: number;
  overlap: { a: string; b: string }[];
  emptyRows: number;
  composerHeight: number | null;
  /** Present only when the capture ran with T414_STRESS_LABELS=1. */
  stressed?: WidthReading;
  stability?: { rows: number; level: string | null }[];
}

type Geometry = Record<string, Record<string, WidthReading>>;

const jsonPath = process.env.COMPOSER_GEOMETRY_JSON;
const baselinePath = process.env.COMPOSER_BASELINE_JSON;
const geometry: Geometry | null = jsonPath ? (JSON.parse(readFileSync(jsonPath, "utf8")) as Geometry) : null;
const baseline: Geometry | null = baselinePath
  ? (JSON.parse(readFileSync(baselinePath, "utf8")) as Geometry)
  : null;
const skip = geometry ? false : "set COMPOSER_GEOMETRY_JSON to a probe capture to run this gate";

/** The acceptance widths from the brief, skipping any the capture did not take. */
const WIDTHS = ["320", "400", "480", "640", "800", "1024", "1280"];
const SEND_LIKE = /send|submit|stop|cancel/i;

test("T-414 geometry: no two controls overlap at any measured width or strip mode", { skip }, () => {
  for (const [mode, byWidth] of Object.entries(geometry!)) {
    for (const [width, reading] of Object.entries(byWidth)) {
      const pairs = reading.overlap.map((pair) => `${pair.a} × ${pair.b}`).join(", ");
      assert.equal(reading.overlap.length, 0, `${mode} @ ${width}px overlaps: ${pairs}`);
    }
  }
});

test("T-414 geometry: the primary action is present and inside the composer everywhere", { skip }, () => {
  for (const [mode, byWidth] of Object.entries(geometry!)) {
    for (const [width, reading] of Object.entries(byWidth)) {
      const primary = reading.rows
        .flatMap((row) => row.labels)
        .filter((label) => SEND_LIKE.test(label));
      assert.ok(primary.length > 0, `${mode} @ ${width}px: no Send/Stop control measured`);
      if (!reading.shell) continue;
      // Nothing may be parked outside the composer's own box: that is the
      // "inaccessible mandatory control" failure.
      for (const row of reading.rows) {
        assert.ok(
          row.left >= reading.shell.left - 1 && row.right <= reading.shell.right + 1,
          `${mode} @ ${width}px: a control row (${row.left}..${row.right}) escapes the shell (${reading.shell.left}..${reading.shell.right})`,
        );
      }
    }
  }
});

test("T-414 geometry: no near-empty control row anywhere", { skip }, () => {
  for (const [mode, byWidth] of Object.entries(geometry!)) {
    for (const [width, reading] of Object.entries(byWidth)) {
      for (const row of reading.rows) {
        // A row carrying a single small control that could share a line with a
        // neighbour is exactly the reported waste. 25% is deliberately lenient:
        // the check is for a near-empty strip, not for perfect packing.
        assert.ok(
          row.occupancy >= 0.25 || row.controls > 3,
          `${mode} @ ${width}px: near-empty row with ${row.controls} control(s) at ${Math.round(
            row.occupancy * 100,
          )}% (${row.labels.join(", ")})`,
        );
      }
    }
  }
});

test("T-414 geometry: never more control rows than the baseline at the same width", { skip: skip || !baseline }, () => {
  for (const [mode, byWidth] of Object.entries(geometry!)) {
    const baseWidths = baseline![mode];
    if (!baseWidths) continue;
    for (const [width, reading] of Object.entries(byWidth)) {
      const before = baseWidths[width];
      if (!before) continue;
      assert.ok(
        reading.rows.length <= before.rows.length,
        `${mode} @ ${width}px: ${reading.rows.length} control rows, baseline had ${before.rows.length}`,
      );
    }
  }
});

test("T-414 geometry: clearly denser at the screenshot's ~640px width", { skip: skip || !baseline }, () => {
  // The operator's screenshot is the DEFAULT surface (full strip). Compact mode
  // was already at its floor before this change, so demanding an improvement
  // there would be asking the code to beat two rows with two rows. The gate is
  // therefore: the default surface must be measurably denser, and compact must
  // never regress (the "never more rows than baseline" test covers regressions).
  const reading = geometry!["full"]?.["640"];
  const before = baseline!["full"]?.["640"];
  assert.ok(reading && before, "the full-strip capture and its baseline are both required at 640px");
  const fewerRows = reading.rows.length < before.rows.length;
  const lowerSurface =
    reading.surface !== null &&
    before.surface !== null &&
    reading.surface.height < before.surface.height;
  assert.ok(
    fewerRows || lowerSurface,
    `full @ 640px: not denser than baseline (rows ${reading.rows.length} vs ${before.rows.length}, ` +
      `surface ${reading.surface?.height} vs ${before.surface?.height})`,
  );
});

test("T-414 geometry: compact mode never needs more rows than the default at the same width", { skip }, () => {
  // Compact is the operator's explicit "less of this" setting. Whatever the
  // density policy does to the default surface, it must never push compact into
  // a layout the labelled surface already avoided.
  const full = geometry!["full"];
  const compact = geometry!["compact"];
  if (!full || !compact) return;
  for (const [width, compactReading] of Object.entries(compact)) {
    const fullReading = full[width];
    if (!fullReading) continue;
    assert.ok(
      compactReading.rows.length <= Math.max(fullReading.rows.length, 2),
      `compact @ ${width}px needs ${compactReading.rows.length} rows; the labelled surface needs ${fullReading.rows.length}`,
    );
  }
});

test("T-414 geometry: every required width and mode was actually measured", { skip }, () => {
  const missing: string[] = [];
  for (const mode of ["full", "compact"]) {
    const byWidth = geometry![mode];
    if (!byWidth) {
      missing.push(`${mode}: no capture at all`);
      continue;
    }
    for (const width of WIDTHS) {
      if (!byWidth[width]) missing.push(`${mode} @ ${width}px`);
    }
  }
  assert.deepEqual(missing, [], `the capture is incomplete: ${missing.join(", ")}`);
  for (const [mode, byWidth] of Object.entries(geometry!)) {
    for (const [width, reading] of Object.entries(byWidth)) {
      assert.ok(reading.found.toolbar, `${mode} @ ${width}px: toolbar missing`);
      assert.ok(reading.found.shell, `${mode} @ ${width}px: shell missing`);
      assert.ok(reading.controls > 0, `${mode} @ ${width}px: no controls measured`);
    }
  }
});

/**
 * The brief names oscillation explicitly: "controls oscillate between rows at a
 * stable width". The probe samples the same width three times a second apart;
 * this gate consumes those samples. It is the only check here that observes the
 * live decision repeatedly rather than once.
 */
test("T-414 geometry: a stable width never alternates rows or density levels", { skip }, () => {
  let sampled = 0;
  for (const [mode, byWidth] of Object.entries(geometry!)) {
    for (const [width, reading] of Object.entries(byWidth)) {
      const stability = (reading as { stability?: { rows: number; level: string | null }[] })
        .stability;
      if (!stability || stability.length < 2) continue;
      sampled += 1;
      const rows = new Set(stability.map((sample) => sample.rows));
      const levels = new Set(stability.map((sample) => sample.level));
      assert.equal(
        rows.size,
        1,
        `${mode} @ ${width}px: rows oscillate across samples: ${stability.map((s) => s.rows).join(" -> ")}`,
      );
      assert.equal(
        levels.size,
        1,
        `${mode} @ ${width}px: density level oscillates: ${stability.map((s) => s.level).join(" -> ")}`,
      );
    }
  }
  assert.ok(sampled > 0, "the capture carries no stability samples: re-run the probe");
});

/**
 * The brief also names localization length and long model names, and neither may
 * be answered by reading the source: a layout that fits "SEND" can still clip
 * "ÜBERSPRINGEN-WEITER". With T414_STRESS_LABELS=1 the probe rewrites the real
 * word spans with a long vendor model name and German action words, waits for
 * the live policy to re-measure, and captures the same width again.
 */
test("T-414 geometry: long and localized labels re-pack without overlapping or clipping", { skip }, () => {
  let stressedReadings = 0;
  for (const [mode, byWidth] of Object.entries(geometry!)) {
    for (const [width, reading] of Object.entries(byWidth)) {
      const stressed = reading.stressed;
      if (!stressed) continue;
      stressedReadings += 1;
      const pairs = stressed.overlap.map((pair) => `${pair.a} × ${pair.b}`).join(", ");
      assert.equal(
        stressed.overlap.length,
        0,
        `${mode} @ ${width}px with long labels overlaps: ${pairs}`,
      );
      // Growing the text may legitimately add a row — the brief allows that at
      // narrow widths — but it must never clip, lose the primary action, or push
      // a row out of the composer.
      assert.ok(stressed.controls > 0, `${mode} @ ${width}px: long labels lost every control`);
      const primary = stressed.rows.flatMap((row) => row.labels).filter((label) => SEND_LIKE.test(label));
      assert.ok(primary.length > 0, `${mode} @ ${width}px: long labels hid the Send/Stop control`);
      if (reading.shell && stressed.rows.length) {
        for (const row of stressed.rows) {
          assert.ok(
            row.left >= reading.shell.left - 1 && row.right <= reading.shell.right + 1,
            `${mode} @ ${width}px with long labels: a row (${row.left}..${row.right}) escapes the shell`,
          );
        }
      }
      // The width did not change, so the height must stay bounded: a re-pack
      // that grows without bound is a wrap loop, not a layout.
      assert.ok(
        stressed.rows.length <= reading.rows.length + 2,
        `${mode} @ ${width}px with long labels: ${stressed.rows.length} rows from ${reading.rows.length} (unbounded growth)`,
      );
    }
  }
  assert.ok(
    stressedReadings > 0,
    "the capture carries no long-label readings: re-run the probe with T414_STRESS_LABELS=1",
  );
});
