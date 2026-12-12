import { useEffect, useMemo, useRef, useState } from "react";
import type { ZaicodeModelButton } from "./zaicodeModelButtonsModel.js";

/**
 * T-811: "buttons or dropdown" is decided by how many models there are, and the
 * model list grows one model at a time while providers and subscriptions are
 * being read. Every intermediate count was drawn: one button, two, four, six,
 * then the seventh model removed them all for the dropdown. On a narrow
 * composer that moved the send row up and down by a line for several seconds.
 *
 * A set of buttons is therefore shown once it has stopped changing. Until then
 * the composer keeps what it already showed: the last settled buttons that still
 * exist, or the dropdown, which always lists every model. A set seen settled
 * before is shown at once, so opening another chat never waits.
 */

/** Longer than the gaps between two catalogue updates on a cold start (2.1 s measured). */
export const ZAICODE_MODEL_BUTTONS_SETTLE_MS = 2_500;

/**
 * How many settled sets are remembered. A provider that keeps renaming its models
 * makes a new set every time, and the window can stay open for weeks. Forgetting
 * one only costs a repeated settle time for that set.
 */
export const ZAICODE_SETTLED_SETS_KEPT = 32;

export function zaicodeModelButtonsSignature(
  buttons: readonly ZaicodeModelButton[] | null,
): string | null {
  return buttons && buttons.length > 0
    ? JSON.stringify(buttons.map((button) => button.value))
    : null;
}

/**
 * The buttons to draw now. `live` always wins on content: labels are current and
 * a model that is gone takes its button with it, settled or not.
 */
export function zaicodeShownModelButtons(
  live: readonly ZaicodeModelButton[] | null,
  settledSignature: string | null,
): ZaicodeModelButton[] | null {
  if (!live || settledSignature === null) return null;
  const settled = new Set(JSON.parse(settledSignature) as string[]);
  const shown = live.filter((button) => settled.has(button.value));
  return shown.length > 0 ? shown : null;
}

export class ZaicodeModelButtonsSettler {
  readonly #settled = new Set<string>();

  isSettled(signature: string): boolean {
    return this.#settled.has(signature);
  }

  /** Remembers a settled set as the newest one and forgets the oldest above the limit. */
  #remember(signature: string): void {
    this.#settled.delete(signature);
    this.#settled.add(signature);
    for (const oldest of this.#settled) {
      if (this.#settled.size <= ZAICODE_SETTLED_SETS_KEPT) break;
      this.#settled.delete(oldest);
    }
  }

  /** Reports `signature` once it has stayed live for the settle time. Returns the cancel. */
  watch(signature: string, onSettled: () => void): () => void {
    const timer = setTimeout(() => {
      this.#remember(signature);
      onSettled();
    }, ZAICODE_MODEL_BUTTONS_SETTLE_MS);
    return () => clearTimeout(timer);
  }
}

const settler = new ZaicodeModelButtonsSettler();

export function useZaicodeSettledModelButtons(
  live: readonly ZaicodeModelButton[] | null,
): ZaicodeModelButton[] | null {
  const signature = zaicodeModelButtonsSignature(live);
  const [, rerender] = useState(0);
  const shownSignature = useRef<string | null>(null);
  // No buttons to offer (no models yet, or too many) is never delayed.
  if (signature === null || settler.isSettled(signature)) shownSignature.current = signature;
  useEffect(() => {
    if (signature === null || settler.isSettled(signature)) return;
    return settler.watch(signature, () => rerender((value) => value + 1));
  }, [signature]);
  const settledSignature = shownSignature.current;
  return useMemo(() => zaicodeShownModelButtons(live, settledSignature), [live, settledSignature]);
}
