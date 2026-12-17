/**
 * What a CONTINUE click resolved to (T-318, SRC-230). The gesture never
 * creates a session: a plain click sends `cc` in the session that has focus,
 * Shift+click empties that session first and sends `cc` once the clear is
 * acknowledged. Without a session there is nothing to clear, so Shift
 * degrades to a plain send in the draft.
 */
export type ZaicodeStartPlan = { kind: "send" } | { kind: "clearThenSend" } | { kind: "skip" };

export function planZaicodeStart(input: {
  shiftKey: boolean;
  disabled: boolean;
  sessionId: string | null;
}): ZaicodeStartPlan {
  if (input.disabled) return { kind: "skip" };
  if (input.shiftKey && input.sessionId) return { kind: "clearThenSend" };
  return { kind: "send" };
}
