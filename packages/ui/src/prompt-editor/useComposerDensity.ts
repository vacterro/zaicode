import { useLayoutEffect, useRef } from "react";
import {
  allComposerDensityAttributes,
  composerBoxesOverlap,
  composerDensityAttributes,
  COMPOSER_DENSITY_MAX_LEVEL,
  countComposerRows,
  resolveComposerDensityLevel,
  type ComposerDensityAttribute,
  type ComposerDensityLevel,
} from "./composerDensityPolicy.js";

/**
 * T-414 — applies the shared composer density policy to the live surface.
 *
 * The policy (composerDensityPolicy.ts) decides; this hook measures and
 * projects. It measures the REAL surface rather than a hidden clone because the
 * strip's width depends on live content (phase, ticket id, board counts, engine
 * route) that a clone would have to reproduce exactly, and because a clone
 * inserted next to the shell would be measured with the shell's own width only
 * by accident of layout.
 *
 * Measurement walks the levels in one synchronous task: write the level
 * attributes, read the control rows, move on. The browser paints once, after the
 * task unwinds, so no intermediate level is ever visible.
 *
 * Convergence: the level is written only when it changes, and the decision is a
 * function of measured row counts alone, so a settled surface re-decides the
 * same level and stops touching the DOM. Observers coalesce per animation frame.
 */

/** Every visible control of the composer control surface. */
const CONTROL_SELECTOR = "button,[role=button],input,select,textarea,a[href]";
/** The control bands whose rows decide the level. */
const BAND_SELECTOR = "[data-zaicode-saipen-strip],[data-zaicode-composer-toolbar]";
/** The toolbar-fit probe: a hidden clone appended for one synchronous measurement. */
const FIT_PROBE_ATTRIBUTE = "data-composer-fit-probe";

/**
 * T-810: only a change inside a control band (or a band coming or going) can
 * change the decision. The shell also holds the editor, whose every keystroke
 * mutates it, and the toolbar-fit probe, appended and removed on each fit:
 * re-running the four-level ladder for those cost a forced layout per level.
 * Width and height changes still arrive through the ResizeObserver.
 */
function bandsMutated(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    const target =
      record.target.nodeType === Node.ELEMENT_NODE
        ? (record.target as Element)
        : record.target.parentElement;
    if (!target || target.closest(`[${FIT_PROBE_ATTRIBUTE}]`)) continue;
    if (target.closest(BAND_SELECTOR)) return true;
    if (record.type !== "childList") continue;
    for (const node of [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)]) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const element = node as Element;
      if (element.hasAttribute(FIT_PROBE_ATTRIBUTE)) continue;
      if (element.matches(BAND_SELECTOR) || element.querySelector(BAND_SELECTOR)) return true;
    }
  }
  return false;
}

interface ControlBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function controlBoxes(shell: HTMLElement): ControlBox[] | null {
  const bands = shell.querySelectorAll<HTMLElement>(BAND_SELECTOR);
  if (bands.length === 0) return null;
  const boxes: ControlBox[] = [];
  for (const band of bands) {
    // T-826: a toolbar the fit ladder put on one line is one row by construction. Its controls are still
    // laid out for the previous strip width while this ladder walks the levels, and would read as an
    // overlap that no level can win.
    if (band.dataset.composerOneLine === "true") {
      const box = band.getBoundingClientRect();
      if (box.width > 0 && box.height > 0)
        boxes.push({ left: box.left, right: box.right, top: box.top, bottom: box.bottom });
      continue;
    }
    for (const element of band.querySelectorAll<HTMLElement>(CONTROL_SELECTOR)) {
      const box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) continue;
      boxes.push({ left: box.left, right: box.right, top: box.top, bottom: box.bottom });
    }
  }
  return boxes.length > 0 ? boxes : null;
}

/**
 * Control rows the surface needs right now, or null when it cannot be measured
 * (no bands yet, or nothing visible). `Infinity` means two controls overlapped:
 * that level must never win, however few rows it claims.
 */
function measureControlRows(shell: HTMLElement): number | null {
  const boxes = controlBoxes(shell);
  if (!boxes) return null;
  if (composerBoxesOverlap(boxes)) return Number.POSITIVE_INFINITY;
  const shortest = Math.min(...boxes.map((box) => box.bottom - box.top));
  return countComposerRows(boxes, Math.max(4, shortest / 2));
}

/** Writes exactly the attributes the policy declares active for `level`. */
function applyDensityLevel(shell: HTMLElement, level: ComposerDensityLevel): boolean {
  let changed = false;
  const active = new Set<ComposerDensityAttribute>(composerDensityAttributes(level));
  for (const attribute of allComposerDensityAttributes()) {
    const on = active.has(attribute);
    if ((shell.dataset[attribute] !== undefined) === on) continue;
    if (on) shell.dataset[attribute] = "true";
    else delete shell.dataset[attribute];
    changed = true;
  }
  if (shell.dataset.composerDensity !== String(level)) {
    shell.dataset.composerDensity = String(level);
    changed = true;
  }
  return changed;
}

export function useComposerDensity() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shell = ref.current;
    if (!shell) return;
    let frame = 0;
    let disposed = false;
    const update = () => {
      if (disposed || !shell.isConnected) return;
      if (shell.getBoundingClientRect().width <= 0) return;
      const live = Number(shell.dataset.composerDensity ?? "0");
      const rowCounts: number[] = [];
      for (let level = 0; level <= COMPOSER_DENSITY_MAX_LEVEL; level += 1) {
        applyDensityLevel(shell, level as ComposerDensityLevel);
        const rows = measureControlRows(shell);
        if (rows === null) {
          // Not measurable yet (the strip is still mounting): restore and let
          // the mutation that brings the controls schedule the real decision.
          applyDensityLevel(shell, live as ComposerDensityLevel);
          return;
        }
        rowCounts.push(rows);
      }
      applyDensityLevel(shell, resolveComposerDensityLevel({ rowCounts, liveLevel: live }));
    };
    // One decision per frame: several fractional ResizeObserver frames per
    // settle must not each walk the whole ladder.
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    resize?.observe(shell);
    // The bands are observed too: a change elsewhere in the shell (filtered
    // out below) that resizes a band still reaches the decision.
    const observedBands = new Set<Element>();
    const observeBands = () => {
      if (!resize) return;
      for (const band of shell.querySelectorAll(BAND_SELECTOR)) {
        if (observedBands.has(band)) continue;
        observedBands.add(band);
        resize.observe(band);
      }
      for (const band of observedBands) {
        if (shell.contains(band)) continue;
        observedBands.delete(band);
        resize.unobserve(band);
      }
    };
    // Only content mutations are observed, never attributes: applying a level
    // writes attributes and must not re-trigger the decision.
    const mutations = new MutationObserver((records) => {
      if (!bandsMutated(records)) return;
      observeBands();
      schedule();
    });
    mutations.observe(shell, { childList: true, subtree: true, characterData: true });
    observeBands();
    schedule();
    // A late font swap changes every label's width without mutating the DOM.
    void document.fonts?.ready.then(schedule).catch(() => undefined);
    return () => {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      resize?.disconnect();
      mutations.disconnect();
    };
  }, []);
  return ref;
}
