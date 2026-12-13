import { useEffect, useRef, useState, type RefObject } from "react";
import { registerZaicodeHotkeyHandler } from "@/zaicode/zaicodeHotkeys.js";

/**
 * T-827: "Clear the queue" acts on the conversation in use. The panel exists only while
 * something is queued, so the key does nothing anywhere else. With several conversations
 * side by side the last one focused wins: its panel registers again and the latest
 * registration is the one that runs.
 */
export function useZaicodeClearQueueHotkey(
  panelRef: RefObject<HTMLElement | null>,
  onClear: (() => void) | undefined,
): void {
  const [focusTick, setFocusTick] = useState(0);
  const enabled = Boolean(onClear);
  useEffect(() => {
    if (!enabled) return;
    const onFocusIn = (event: FocusEvent) => {
      const pane = panelRef.current?.closest("[data-v4-conversation-drop-target]");
      if (pane && event.target instanceof Node && pane.contains(event.target))
        setFocusTick((tick) => tick + 1);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [enabled, panelRef]);
  const latest = useRef(onClear);
  latest.current = onClear;
  useEffect(() => {
    if (!enabled) return;
    return registerZaicodeHotkeyHandler("queue.clear", () => latest.current?.());
  }, [enabled, focusTick]);
}
