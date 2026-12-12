import { useEffect } from "react";
import { isZaicodeProductMode } from "@zcode/shared";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";
import { useZaicodeSessionBriefs } from "./zaicodeContinue.js";
import { zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
import { armZaicodeAutoGoalTail } from "./zaicodeAutoGoalTail.js";
import { zaicodeActiveText } from "../i18n/activeText.js";

/**
 * T-480 (SRC-343): hover Ctrl+V on a sidebar project/session row pastes the real
 * Windows clipboard payload to THAT target through the native dispatch pipeline
 * (the same off-pane continue host the ▶ uses -- no session switch), then arms
 * the T-482 auto-goal tail so /goal cc all is admitted natively (sendGoalCommand,
 * queue-drain gate, exactly-once claim) once the pasted work drains. Authority is
 * the CLI's own admission: a session waiting on a human is never pasted into, and
 * a refused send arms nothing.
 */

export interface ZaicodeSidebarPasteTarget {
  /** Same key the session briefs publish (workspaceIdentity?.trim() || workspacePath). */
  projectKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
  label: string;
}

export type ZaicodeSidebarPasteOutcome =
  | { pasted: true; sessionId: string; textLength: number; goalArmed: boolean }
  | { pasted: false; why: string };

const hover = { current: null as ZaicodeSidebarPasteTarget | null };
const inFlight = new Set<string>();

/** Rows call this from their existing mouse handlers; the last pointer wins. */
export function setZaicodeSidebarPasteHover(target: ZaicodeSidebarPasteTarget | null): void {
  hover.current = target;
}

export function zaicodeSidebarPasteHovered(): ZaicodeSidebarPasteTarget | null {
  return hover.current;
}

/** One keypress, one paste: key v, a hover target, no editable focus, no key repeat. */
export function zaicodeSidebarPasteShouldHandle(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; repeat: boolean },
  hovered: ZaicodeSidebarPasteTarget | null,
  productMode: boolean,
): boolean {
  if (!productMode || !hovered || event.repeat) return false;
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
  return event.key.toLowerCase() === "v";
}

/** Authority boundary: a session waiting on a human answer is never pasted into. */
export function zaicodeSidebarPasteAdmits(
  brief: Pick<import("./zaicodeSessionBrief.js").ZaicodeSessionBrief, "running" | "waiting"> | null,
): { admit: true } | { admit: false; why: string } {
  if (brief?.waiting) return { admit: false, why: zaicodeActiveText("zaicode.sidebarPaste.itWaitsForYourAnswer") };
  return { admit: true };
}

/**
 * The paste itself, with every effect injected so tests run it without a DOM.
 * A refused or failed send arms nothing -- the /goal tail only follows a real
 * admission, never a wish.
 */
export async function dispatchZaicodeSidebarPaste(input: {
  target: ZaicodeSidebarPasteTarget;
  brief: Pick<import("./zaicodeSessionBrief.js").ZaicodeSessionBrief, "running" | "waiting"> | null;
  clipboardText: string | null;
  send: (target: ZaicodeSidebarPasteTarget, text: string) => Promise<void>;
  arm: (target: ZaicodeSidebarPasteTarget) => void;
  notify: (message: string, variant?: "default" | "warning") => void;
}): Promise<ZaicodeSidebarPasteOutcome> {
  const { target } = input;
  if (inFlight.has(target.sessionId)) return { pasted: false, why: zaicodeActiveText("zaicode.sidebarPaste.aPasteToThisSession") };
  const admission = zaicodeSidebarPasteAdmits(input.brief);
  if (!admission.admit) {
    input.notify(zaicodeActiveText("zaicode.sidebarPaste.openItBeforePasting", { label: target.label, why: admission.why }), "warning");
    return { pasted: false, why: admission.why };
  }
  const text = input.clipboardText?.trim() ?? "";
  if (!text) {
    input.notify(zaicodeActiveText("zaicode.sidebarPaste.clipboardHasNoTextTo"));
    return { pasted: false, why: zaicodeActiveText("zaicode.sidebarPaste.clipboardIsEmpty") };
  }
  inFlight.add(target.sessionId);
  try {
    await input.send(target, text);
    input.arm(target);
    input.notify(zaicodeActiveText("zaicode.sidebarPaste.pastedToGoalCcAll", { label: target.label }));
    return { pasted: true, sessionId: target.sessionId, textLength: text.length, goalArmed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.notify(zaicodeActiveText("zaicode.sidebarPaste.pasteToFailed", { label: target.label, message }), "warning");
    return { pasted: false, why: message };
  } finally {
    inFlight.delete(target.sessionId);
  }
}

function isEditableTarget(element: Element | null): boolean {
  if (!element) return false;
  return (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    (element instanceof HTMLElement && element.isContentEditable)
  );
}

/** Mount once (ZaicodeAppRuntime, beside the auto-goal tail). */
export function useZaicodeSidebarPaste(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = hover.current;
      if (!zaicodeSidebarPasteShouldHandle(event, target, isZaicodeProductMode())) return;
      if (isEditableTarget(document.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      const brief =
        useZaicodeSessionBriefs
          .getState()
          .sessions.find((b) => b.sessionId === target!.sessionId && b.projectKey === target!.projectKey) ?? null;
      const handle = zaicodeContinueHandleFor({
        key: target!.projectKey,
        path: target!.workspacePath,
        ...(target!.workspaceIdentity ? { identity: target!.workspaceIdentity } : {}),
      });
      if (!handle) {
        logger.warn("[zaicode] sidebar paste: no continue host", { projectKey: target!.projectKey });
        return;
      }
      void (async () => {
        await dispatchZaicodeSidebarPaste({
          target: target!,
          brief,
          clipboardText: await navigator.clipboard.readText().catch(() => null),
          send: async (t, text) => {
            await handle.send(t.sessionId, { kind: "text", text });
          },
          arm: (t) => {
            armZaicodeAutoGoalTail({ projectKey: t.projectKey, sessionId: t.sessionId });
          },
          notify: (message, variant) => toast(message, variant ? { variant } : undefined),
        });
      })();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
}
