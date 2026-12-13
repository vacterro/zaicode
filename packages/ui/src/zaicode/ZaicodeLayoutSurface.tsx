import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ZAICODE_LAYOUT_ITEM_ATTRIBUTE } from "./ZaicodeLayoutBar.js";
import { ZaicodeLayoutElementMenuItems } from "./ZaicodeLayoutElementMenu.js";
import { ZaicodeLayoutBarEditor } from "./ZaicodeLayoutListEditor.js";
import { ZaicodeRightClickSettings } from "./ZaicodePrefControls.js";
import type { ZaicodeLayoutBarId } from "./zaicodeLayoutPrefs.js";
import type { ZaicodeRightClickPrefKey } from "./zaicodeUiPrefs.js";

interface MenuTarget {
  id: string;
  x: number;
  y: number;
}

/** The element menu at the pointer. The anchor lives in <body>: a transformed sidebar would shift a fixed box inside it. */
function MenuAtPointer({
  target,
  onClose,
  children,
}: {
  target: MenuTarget;
  onClose: () => void;
  children: ReactNode;
}) {
  const origin = useRef<HTMLElement | null>(null);
  useEffect(() => {
    origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);
  return (
    <DropdownMenu open onOpenChange={(open) => (open ? undefined : onClose())}>
      {createPortal(
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden="true"
            className="pointer-events-none fixed size-0"
            style={{ left: target.x, top: target.y }}
          />
        </DropdownMenuTrigger>,
        document.body,
      )}
      <DropdownMenuContent
        className="w-56"
        data-zaicode-layout-menu={target.id}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (origin.current?.isConnected) origin.current.focus({ preventScroll: true });
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The right button over an arranged bar: on an element its own menu, on empty
 * space the bar's editor. One pair of listeners per bar, however many buttons
 * it holds.
 */
export function ZaicodeLayoutSurface({
  bar,
  title,
  hint,
  preferenceKey,
  editor,
  side,
  align,
  className,
  children,
}: {
  bar: ZaicodeLayoutBarId;
  title: string;
  hint?: string;
  preferenceKey: ZaicodeRightClickPrefKey;
  /** The bar's editor when it has more than the list (the footer's profile choice). */
  editor?: (renameId: string | null) => ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  className?: string;
  children: ReactNode;
}) {
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [renameId, setRenameId] = useState<string | null>(null);
  const arrange = (rename: string | null) => {
    setRenameId(rename);
    // After the menu let go of the focus, or its closing would shut the panel again.
    window.setTimeout(() => setPanelOpen(true), 0);
  };
  const onElementMenu = (event: MouseEvent<HTMLDivElement>): boolean => {
    const target = event.target as HTMLElement;
    const element = target.closest<HTMLElement>(`[${ZAICODE_LAYOUT_ITEM_ATTRIBUTE}]`);
    const id = element?.getAttribute(ZAICODE_LAYOUT_ITEM_ATTRIBUTE);
    if (element && id) {
      const box = element.getBoundingClientRect();
      // The Menu key reports no pointer position: open under the element then.
      const keyboard = event.clientX === 0 && event.clientY === 0;
      setMenu({
        id,
        x: keyboard ? box.left : event.clientX,
        y: keyboard ? box.bottom : event.clientY,
      });
      return true;
    }
    // A panel or a menu opened from a button here bubbles through React, not through the bar: leave it alone.
    return !event.currentTarget.contains(target);
  };
  return (
    <>
      <ZaicodeRightClickSettings
        wide
        title={title}
        {...(hint ? { hint } : {})}
        preferenceKey={preferenceKey}
        panel={editor ? editor(renameId) : <ZaicodeLayoutBarEditor bar={bar} renameId={renameId} />}
        {...(side ? { side } : {})}
        {...(align ? { align } : {})}
        {...(className ? { className } : {})}
        open={panelOpen}
        onOpenChange={(open) => {
          setPanelOpen(open);
          if (open) setRenameId(null);
        }}
        onElementMenu={onElementMenu}
      >
        {children}
      </ZaicodeRightClickSettings>
      {menu ? (
        <MenuAtPointer
          key={`${menu.id}:${menu.x}:${menu.y}`}
          target={menu}
          onClose={() => setMenu(null)}
        >
          <ZaicodeLayoutElementMenuItems
            bar={bar}
            id={menu.id}
            onRename={(id) => arrange(id)}
            onArrange={() => arrange(null)}
          />
        </MenuAtPointer>
      ) : null}
    </>
  );
}
