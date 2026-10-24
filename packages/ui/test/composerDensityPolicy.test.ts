/**
 * T-414 / SRC-304 — the composer density policy.
 *
 * The packaged-UI geometry matrix lives in
 * `packages/ui/test/composerDensityGeometry.test.ts` (it needs a built app);
 * this file exercises the decision itself, which is DOM-free on purpose.
 *
 * The reported failure is in the fixture: the old surface needed THREE control
 * rows at 640px with two of them under 60% occupied. The tests below pin the
 * properties that make the new policy unable to reproduce it, and the RED case
 * replays the old "each group wraps itself" behaviour.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  allComposerDensityAttributes,
  composerBoxesOverlap,
  composerDensityAttributes,
  COMPOSER_DENSITY_LEVELS,
  COMPOSER_DENSITY_MAX_LEVEL,
  countComposerRows,
  resolveComposerDensityLevel,
} from "@/prompt-editor/composerDensityPolicy.js";

/** Boxes from one row of controls: same vertical band, laid left to right. */
function row(top: number, widths: number[], height = 24): { left: number; right: number; top: number; bottom: number }[] {
  let left = 0;
  return widths.map((width) => {
    const box = { left, right: left + width, top, bottom: top + height };
    left += width;
    return box;
  });
}

test("T-414: one row of controls counts as one row, whatever the widths", () => {
  assert.equal(countComposerRows(row(0, [30, 60, 40, 80]), 12), 1);
  assert.equal(countComposerRows([], 12), 0);
  assert.equal(
    countComposerRows(
      [
        { top: 0, bottom: 0 },
        { top: 0, bottom: 0 },
      ],
      12,
    ),
    0,
    "zero-size controls are not rows",
  );
});

test("T-414: two stacked bands count as two rows", () => {
  const boxes = [...row(0, [40, 40]), ...row(30, [40, 40])];
  assert.equal(countComposerRows(boxes, 12), 2);
});

test("T-414: rows are clustered by centre, so mixed heights on one line count once", () => {
  const boxes = [
    { top: 0, bottom: 32 }, // a tall button
    { top: 6, bottom: 22 }, // a short chip sharing its line
    { top: 40, bottom: 56 },
  ];
  assert.equal(countComposerRows(boxes, 10), 2, "the two centres at 16px and 14px are one row");
});

test("T-414: an overlap makes a level unusable", () => {
  assert.equal(composerBoxesOverlap(row(0, [40, 40])), false);
  assert.equal(
    composerBoxesOverlap([
      { left: 0, right: 40, top: 0, bottom: 20 },
      { left: 30, right: 70, top: 5, bottom: 25 },
    ]),
    true,
  );
  // Touching edges are not an overlap: a 1px tolerance absorbs sub-pixel noise.
  assert.equal(
    composerBoxesOverlap([
      { left: 0, right: 40, top: 0, bottom: 20 },
      { left: 40.5, right: 80, top: 0, bottom: 20 },
    ]),
    false,
  );
});

test("T-414: the reported 3-row layout loses to a 2-row level even when the 2-row level is denser", () => {
  // RED: the old surface at 640px — three rows, two of them under 60% full.
  const oldSurface = [3, 3, 3, 3];
  // GREEN: level 1 shares the modes row, so two rows are enough.
  const policy = [3, 2, 2, 2];
  assert.equal(resolveComposerDensityLevel({ rowCounts: policy, liveLevel: 0 }), 1);
  assert.ok(
    resolveComposerDensityLevel({ rowCounts: policy, liveLevel: 0 }) >
      resolveComposerDensityLevel({ rowCounts: oldSurface, liveLevel: 0 }) - 1,
    "the chosen level is the one that removes the row",
  );
});

test("T-414: labels come back when they cost no extra row (tie goes to the lowest level)", () => {
  // Wide surface: every level is one row, so the labelled layout wins.
  assert.equal(resolveComposerDensityLevel({ rowCounts: [1, 1, 1, 1], liveLevel: 3 }), 0);
  // The winning level does not depend on the live level: no hysteresis dead lock.
  assert.equal(resolveComposerDensityLevel({ rowCounts: [1, 1, 1, 1], liveLevel: 0 }), 0);
});

test("T-414: the densest level wins only when it is the sole way to fewer rows", () => {
  assert.equal(resolveComposerDensityLevel({ rowCounts: [4, 3, 3, 2], liveLevel: 0 }), 3);
  assert.equal(resolveComposerDensityLevel({ rowCounts: [3, 2, 2, 2], liveLevel: 0 }), 1);
});

test("T-414: an unusable level (overlap) can never be selected", () => {
  const overlap = Number.POSITIVE_INFINITY;
  // Level 1 claims one row but overlapped: level 0 with two rows is the honest pick.
  assert.equal(resolveComposerDensityLevel({ rowCounts: [2, overlap, overlap, overlap], liveLevel: 3 }), 0);
  // Every level broken: hold the live level instead of inventing one.
  assert.equal(
    resolveComposerDensityLevel({ rowCounts: [overlap, overlap, overlap, overlap], liveLevel: 2 }),
    2,
  );
});

test("T-414: the decision is a fixed point at every width", () => {
  const surfaces = [
    [3, 2, 2, 2],
    [1, 1, 1, 1],
    [4, 3, 3, 2],
    [2, 2, 1, 1],
  ];
  for (const rowCounts of surfaces) {
    for (let live = 0; live <= COMPOSER_DENSITY_MAX_LEVEL; live += 1) {
      const once = resolveComposerDensityLevel({ rowCounts, liveLevel: live });
      const twice = resolveComposerDensityLevel({ rowCounts, liveLevel: once });
      assert.equal(twice, once, `${rowCounts.join(",")} from ${live}: second pass must not move`);
    }
  }
});

test("T-414: neighboring widths cannot alternate between two levels", () => {
  // A pair of adjacent widths whose row counts are 3 then 2: each width settles
  // on its own level and re-deciding at the same width never flips.
  const widths = [
    { width: 639, rowCounts: [3, 3, 3, 3] },
    { width: 640, rowCounts: [3, 2, 2, 2] },
    { width: 641, rowCounts: [3, 2, 2, 2] },
  ];
  for (const { width, rowCounts } of widths) {
    const settled = resolveComposerDensityLevel({ rowCounts, liveLevel: 0 });
    for (let pass = 0; pass < 5; pass += 1) {
      assert.equal(
        resolveComposerDensityLevel({ rowCounts, liveLevel: settled }),
        settled,
        `${width}px must hold level ${settled}`,
      );
    }
  }
});

test("T-414: the level attributes are cumulative and never repeat", () => {
  const seen: string[] = [];
  for (let level = 0; level <= COMPOSER_DENSITY_MAX_LEVEL; level += 1) {
    const attributes = composerDensityAttributes(level);
    assert.equal(new Set(attributes).size, attributes.length, `level ${level} has no duplicates`);
    for (const previous of seen) {
      assert.ok(attributes.includes(previous as never), `level ${level} keeps ${previous}`);
    }
    seen.push(...attributes);
  }
  assert.equal(composerDensityAttributes(0).length, 0, "level 0 changes nothing");
  assert.deepEqual(
    new Set(allComposerDensityAttributes()),
    new Set(COMPOSER_DENSITY_LEVELS.flatMap((entry) => entry.attributes)),
    "the teardown set is exactly what the levels declare",
  );
  assert.equal(
    composerDensityAttributes(COMPOSER_DENSITY_MAX_LEVEL).length,
    allComposerDensityAttributes().length,
  );
});

test("T-414: every level shortens something, and level 0 shortens nothing", () => {
  for (const entry of COMPOSER_DENSITY_LEVELS) {
    if (entry.level === 0) assert.equal(entry.attributes.length, 0);
    else assert.ok(entry.attributes.length > 0, `level ${entry.level} must have an effect`);
  }
});

test("T-414: the hook reads the policy and never re-implements the decision", () => {
  const hook = readFileSync(
    join(import.meta.dirname, "../src/prompt-editor/useComposerDensity.ts"),
    "utf8",
  );
  assert.match(hook, /from "\.\/composerDensityPolicy\.js"/, "the decision lives in the tested module");
  assert.match(hook, /resolveComposerDensityLevel\(/, "the hook applies the policy");
  assert.match(hook, /composerDensityAttributes\(/, "the attribute list comes from the policy");
  assert.match(hook, /requestAnimationFrame/, "observer bursts batch per frame");
  assert.match(hook, /cancelAnimationFrame/, "the batch is disposed with the shell");
  // The projection must observe content only: observing attributes would make
  // writing the level re-trigger the measurement that wrote it.
  assert.match(
    hook,
    /mutations\.observe\(shell, \{ childList: true, subtree: true, characterData: true \}\)/,
    "only content mutations are observed",
  );
  assert.doesNotMatch(hook, /attributes:\s*true/, "attribute writes must never re-trigger the decision");
});

test("T-414: the stylesheet projects every level the policy declares", () => {
  const css = readFileSync(join(import.meta.dirname, "../src/styles.css"), "utf8");
  for (const attribute of allComposerDensityAttributes()) {
    // dataset composerDensityModes -> attribute [data-composer-density-modes]
    const kebab = attribute
      .replace(/^composerDensity/, "composer-density-")
      .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    assert.ok(
      css.includes(`[data-${kebab}]`),
      `styles.css must project data-${kebab} (declared by the policy)`,
    );
  }
  // No level may pin a row: wrapping is what guarantees no control is clipped.
  const densityRules = [...css.matchAll(/\[data-composer-density-[a-z]+\][^{]*\{([^}]*)\}/g)].map(
    (match) => match[1],
  );
  assert.ok(densityRules.length > 0, "the density projection exists");
  for (const body of densityRules) {
    assert.doesNotMatch(body, /flex-wrap\s*:\s*nowrap/, `a density rule must not forbid wrapping: ${body.trim()}`);
  }
});
