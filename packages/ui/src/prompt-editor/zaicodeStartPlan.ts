import { ZAICODE_SAIPEN_START_COMMAND } from "@/zaicode/zaicodeSaipen.js";

/**
 * T-318 (SRC-230): what a START click resolved to. The gesture never creates a
 * session any more -- a plain click sends the goal in the session that has
 * focus, and Shift+click empties that session first.
 */
export type ZaicodeStartPlan =
  | { kind: "worker" }
  | { kind: "send" }
  | { kind: "clearThenSend" }
  | { kind: "skip" };

/**
 * A subscription engine picked on the sidebar keeps its worker route on a plain
 * click only; Shift always means "here". Without a session there is nothing to
 * clear, so Shift degrades to a plain send in the draft.
 */
export function planZaicodeStart(input: {
  shiftKey: boolean;
  disabled: boolean;
  sessionId: string | null;
  engineAccount: unknown;
}): ZaicodeStartPlan {
  if (input.disabled) return { kind: "skip" };
  if (input.shiftKey) return input.sessionId ? { kind: "clearThenSend" } : { kind: "send" };
  if (input.engineAccount) return { kind: "worker" };
  return { kind: "send" };
}

/** The START button's own words (compact row, aria, tooltip) for both routes, as bundle ids. */
export function zaicodeStartCopy(engineAccount: { short: string; label: string } | null): {
  compactId: string;
  compactValues?: Record<string, string | number>;
  ariaId: string;
  ariaValues?: Record<string, string | number>;
  titleId: string;
  titleValues?: Record<string, string | number>;
} {
  if (engineAccount) {
    return {
      compactId: "zaicode.startPlan.workerCompact",
      compactValues: { short: engineAccount.short, command: ZAICODE_SAIPEN_START_COMMAND },
      ariaId: "zaicode.startPlan.workerAria",
      ariaValues: { label: engineAccount.label },
      titleId: "zaicode.startPlan.workerTitle",
      titleValues: { short: engineAccount.short, label: engineAccount.label, command: ZAICODE_SAIPEN_START_COMMAND },
    };
  }
  return {
    compactId: "zaicode.startPlan.sendCompact",
    compactValues: { command: ZAICODE_SAIPEN_START_COMMAND },
    ariaId: "zaicode.startPlan.sendAria",
    titleId: "zaicode.startPlan.sendTitle",
    titleValues: { command: ZAICODE_SAIPEN_START_COMMAND },
  };
}
