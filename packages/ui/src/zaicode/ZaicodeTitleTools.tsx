import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { WINDOWS_CAPTION_CONTROL_CLASS } from "@/windowCaptionControls.js";
import { useZaicodeLayoutBar } from "./ZaicodeLayoutBar.js";
import { ZaicodeLayoutSurface } from "./ZaicodeLayoutSurface.js";
import { useZaicodeLayout, type ZaicodeTitleToolId } from "./zaicodeLayoutPrefs.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";

/** Below these header widths a widget leaves the bar; inside a group's menu it is there at any width. */
const NARROW: Readonly<Record<ZaicodeTitleToolId, string>> = {
  clock: "@max-[680px]/workspace-header:hidden",
  resets: "@max-[580px]/workspace-header:hidden",
  limits: "@max-[580px]/workspace-header:hidden",
  saimail: "@max-[420px]/workspace-header:hidden",
  terminal: "@max-[420px]/workspace-header:hidden",
  editor: "@max-[500px]/workspace-header:hidden",
};

/**
 * SAIMAIL "while relevant": only its button knows whether mail waits, so the
 * button itself stays away. In a group's menu, and in Full view, it is drawn.
 */
export function useZaicodeSaimailUnreadOnly(): boolean {
  const full = useZaicodeUiPrefs((state) => state.actionView === "full");
  const entry = useZaicodeLayout((state) => state.titleTools.find((tool) => tool.id === "saimail"));
  return !full && entry?.when === "relevant" && !entry.group && !entry.pinned;
}

/**
 * T-802: the title bar's own widgets as one arranged bar, like the sidebar's
 * rows: order, groups, "while relevant", hidden ones one right-click away. The
 * side pane switch and the window buttons are not in it: they never move.
 */
export function ZaicodeTitleTools({
  tools,
  useWindowsCaptionSpacing = false,
}: {
  /** The widgets this header can offer; one it cannot (no project open) is null. */
  tools: Readonly<Record<ZaicodeTitleToolId, ReactNode>>;
  useWindowsCaptionSpacing?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const { items, onPointerEnter, onPointerLeave } = useZaicodeLayoutBar<ZaicodeTitleToolId>(
    "title",
    (id) => (tools[id] ? <span className={cn("contents", NARROW[id])}>{tools[id]}</span> : null),
    { groupClassName: useWindowsCaptionSpacing ? WINDOWS_CAPTION_CONTROL_CLASS : undefined },
  );
  return (
    <ZaicodeLayoutSurface
      bar="title"
      title={intl.formatMessage({ id: "zaicode.layout.titleBar.title" })}
      hint={intl.formatMessage({ id: "zaicode.layout.titleBar.hint" })}
      preferenceKey="titleBar"
      align="end"
      className="items-center"
    >
      <div
        className={cn(
          "flex min-h-7 min-w-2 items-center",
          useWindowsCaptionSpacing ? "gap-0" : "gap-0.5",
        )}
        data-zaicode-title-tools
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
      >
        {items.map((item) => item.node)}
      </div>
    </ZaicodeLayoutSurface>
  );
}
