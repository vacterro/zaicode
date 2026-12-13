import { useCallback, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";

/** Controls and their menus answer a right click themselves. */
const OWN_MENU_SELECTOR =
  "button, a, input, select, textarea, [role='menu'], [role='button'], [data-zaicode-own-menu]";

/**
 * T-826: does this right click in the message box paste? Not over selected text (Copy and
 * Cut live in the menu there), not with Shift (the menu stays one key away), not on a
 * control, and not when something inside already answered it.
 */
export function zaicodeRightClickPastes(
  event: { defaultPrevented: boolean; shiftKey: boolean; target: EventTarget | null },
  shell: { contains(node: Node | null): boolean },
  selection: Pick<Selection, "isCollapsed" | "anchorNode"> | null,
): boolean {
  if (event.defaultPrevented || event.shiftKey) return false;
  const target = event.target as Element | null;
  // A menu portalled out of the box still bubbles here through React.
  if (!target || !shell.contains(target)) return false;
  if (target.closest?.(OWN_MENU_SELECTOR)) return false;
  return !(selection && !selection.isCollapsed && shell.contains(selection.anchorNode));
}

/**
 * The paste itself is the browser's own (webContents.paste): files, pictures and long
 * texts arrive exactly as with Ctrl+V. A host without it keeps the usual menu.
 */
export function useZaicodeRightClickPaste(
  inputApiRef: RefObject<LexicalChatInputHandle | null>,
  enabled: boolean,
): ((event: ReactMouseEvent<HTMLElement>) => void) | undefined {
  const wanted = useZaicodeComposerPrefs((state) => state.rightClickPaste) && enabled;
  const pasteIntoFocused = useOptionalPlatform()?.pasteIntoFocused;
  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!pasteIntoFocused) return;
      if (!zaicodeRightClickPastes(event, event.currentTarget, window.getSelection())) return;
      event.preventDefault();
      const editing = event.currentTarget.querySelector("[contenteditable='true']");
      // Inside the text the click has already put the caret where the paste belongs.
      if (!editing?.contains(document.activeElement)) inputApiRef.current?.focus();
      requestAnimationFrame(() => void pasteIntoFocused().catch(() => undefined));
    },
    [inputApiRef, pasteIntoFocused],
  );
  return wanted && pasteIntoFocused ? onContextMenu : undefined;
}
