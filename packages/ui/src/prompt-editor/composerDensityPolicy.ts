/**
 * T-414 / SRC-304 — one packing policy for the WHOLE composer control surface.
 *
 * Before this module the composer had two independent packing owners: the SAIPEN
 * strip wrapped its action row and started a SEPARATE modes row
 * (`flex-wrap` in ZaicodeSaipenControls.tsx), and the toolbar managed its own
 * clusters through the fit ladder (useComposerToolbarFit.ts). Each was locally
 * reasonable and globally blind: the action row could stop at 58% of the width
 * while the group below it began a new row, because neither container could
 * reuse the other's slack. Measured on the packaged app at 640px, that is three
 * control rows (58%, 60%, 100% occupied) and 161px of control surface.
 *
 * The fix is a policy, not a nudge: the surface has a fixed, ordered set of
 * compaction LEVELS. Each level is cumulative, so moving one level never
 * reorders anything the user sees — it only shortens labels. The owner measures
 * how many control ROWS each level needs at the current width and takes the
 * lowest level that reaches the fewest rows.
 *
 * Why row count, not pixels or height:
 *  - Row count is an integer that only changes when a control actually moves to
 *    another line. A policy that released on fractional slack would flip the
 *    moment the label it restored stopped fitting — the T-224 jitter class.
 *  - The operator's report is literally about rows ("unnecessary blank rows",
 *    "wasted horizontal space"). Height follows from rows; minimizing height
 *    directly would drag every surface to its most compact level even where no
 *    row is saved, destroying the labelled layout for nothing.
 *
 * Tie-break: among levels with the fewest rows, the LOWEST level wins, so labels
 * come back whenever they are free. That also makes the decision a fixed point:
 * the winning level's own measurement is what selected it, so the next pass
 * re-decides the same integer and no CSS feedback loop can start.
 *
 * No level introduces `flex-nowrap`: compaction only shortens labels, so an
 * insufficient width produces extra rows rather than clipped or overlapping
 * controls. `countComposerRows` refuses a level whose controls overlap, so the
 * policy can never choose a broken one.
 *
 * Tiers (A mandatory, B frequent, C SAIPEN execution, D secondary) order what
 * each level shortens; A is never touched. The toolbar's own controls (tier B)
 * are compacted by the existing fit ladder, which owns a different axis: it
 * prevents overflow INSIDE one row and keeps Send/Stop fixed. This module owns
 * the row budget ACROSS the bands. The two never write the same state.
 */

/**
 * Highest density level. Level 0 is the fully labelled layout.
 *
 *   0  labelled — actions and modes as the full strip has always shown.
 *   1  mode words become two-letter squares (their full meaning stays in the
 *      tooltip) and the NEXT / THEN / LAST lines share one line instead of
 *      three. This is the level that removes a whole row at typical widths.
 *   2  START / STEP / CLEAR become icon squares and the slot badge keeps only
 *      its glyph, so a single row gets short enough not to push the toolbar.
 *   3  the phase chip keeps the phase and drops the ticket id.
 */
export const COMPOSER_DENSITY_MAX_LEVEL = 3;

export type ComposerDensityLevel = 0 | 1 | 2 | 3;

/** Tiers in packing order. A is never collapsed; D yields first. */
export const COMPOSER_DENSITY_TIERS = {
  /** A — mandatory: the primary action (Send / Stop). Never collapses, never hides. */
  primary: "A",
  /** B — frequent: model, permission mode, thought level (owned by the fit ladder). */
  frequent: "B",
  /** C — SAIPEN execution: START, STEP, CLEAR, modes, phase chip. */
  saipen: "C",
  /** D — secondary: slot badge, board count, NEXT / THEN / LAST, engine route. */
  secondary: "D",
} as const;

export type ComposerDensityTier =
  (typeof COMPOSER_DENSITY_TIERS)[keyof typeof COMPOSER_DENSITY_TIERS];

/** Dataset keys the levels write onto the composer shell. */
export type ComposerDensityAttribute =
  | "composerDensityModes"
  | "composerDensityNotes"
  | "composerDensityActions"
  | "composerDensityPhase";

/**
 * What each level turns on, as the exact dataset keys the stylesheet keys off.
 * `attributes` is cumulative by construction: a level lists its own additions,
 * and `composerDensityAttributes(level)` returns everything up to it. One list,
 * two consumers (the hook writes it, the components and CSS read it).
 */
export const COMPOSER_DENSITY_LEVELS: readonly {
  level: ComposerDensityLevel;
  label: string;
  attributes: readonly ComposerDensityAttribute[];
}[] = [
  { level: 0, label: "labelled", attributes: [] },
  { level: 1, label: "mode squares, inline notes", attributes: ["composerDensityModes", "composerDensityNotes"] },
  { level: 2, label: "icon actions, glyph slot", attributes: ["composerDensityActions"] },
  { level: 3, label: "phase only", attributes: ["composerDensityPhase"] },
];

/** Every attribute active at `level` (the union of all levels up to it). */
export function composerDensityAttributes(
  level: ComposerDensityLevel,
): readonly ComposerDensityAttribute[] {
  const active = new Set<ComposerDensityAttribute>();
  for (const entry of COMPOSER_DENSITY_LEVELS) {
    if (entry.level > level) break;
    for (const attribute of entry.attributes) active.add(attribute);
  }
  return [...active];
}

/** Every attribute any level can write, for teardown/probe assertions. */
export function allComposerDensityAttributes(): readonly ComposerDensityAttribute[] {
  return composerDensityAttributes(COMPOSER_DENSITY_MAX_LEVEL);
}

/**
 * Count the distinct control rows in a set of measured boxes.
 *
 * Rows are clustered by vertical centre, so a tall button and a short chip on
 * the same line count once. The tolerance is the caller's: too small and one
 * visually single row splits in two, too large and two rows merge. The hook and
 * the acceptance probe both derive it the same way — half the shortest
 * control — because that is the only scale present in the data.
 */
export function countComposerRows(
  boxes: readonly { top: number; bottom: number }[],
  tolerance: number,
): number {
  const centres = boxes
    .filter((box) => box.bottom - box.top > 0)
    .map((box) => (box.top + box.bottom) / 2)
    .sort((a, b) => a - b);
  if (centres.length === 0) return 0;
  let rows = 1;
  for (let index = 1; index < centres.length; index += 1) {
    if (centres[index]! - centres[index - 1]! > tolerance) rows += 1;
  }
  return rows;
}

/** Does any box strictly overlap another? A row must never collide with its neighbour. */
export function composerBoxesOverlap(
  boxes: readonly { left: number; right: number; top: number; bottom: number }[],
): boolean {
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ix > 1 && iy > 1) return true;
    }
  }
  return false;
}

/**
 * The level to apply, given the measured row count at every level.
 *
 * `rowCounts[k]` is the control rows level k needed at the current width. A
 * level whose controls overlapped or could not be measured reports
 * `Number.POSITIVE_INFINITY`, so it can never win.
 *
 *  1. Fewest rows. This is the reported failure: rows that could have been one.
 *  2. Lowest level among those. Labels are restored whenever they cost nothing
 *     in rows, so a wide composer keeps its words.
 *  3. If no level is usable, hold the live level rather than guessing.
 */
export function resolveComposerDensityLevel(args: {
  rowCounts: readonly number[];
  liveLevel: number;
}): ComposerDensityLevel {
  const { rowCounts } = args;
  if (rowCounts.length === 0) return 0;
  const maxLevel = Math.min(COMPOSER_DENSITY_MAX_LEVEL, rowCounts.length - 1);
  const live = Math.min(Math.max(0, Math.floor(args.liveLevel || 0)), maxLevel);
  let best = Number.POSITIVE_INFINITY;
  for (const count of rowCounts) {
    if (Number.isFinite(count) && count < best) best = count;
  }
  if (!Number.isFinite(best)) return live as ComposerDensityLevel;
  for (let level = 0; level <= maxLevel; level += 1) {
    if (rowCounts[level] === best) return level as ComposerDensityLevel;
  }
  return live as ComposerDensityLevel;
}
