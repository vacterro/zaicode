import { useState, type MouseEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ZaicodeOverflowItem } from "./ZaicodeOverflowRow.js";
import { ZaicodeIcon } from "./zaicodeIconSlots.js";
import {
  ZAICODE_LAYOUT_BARS,
  useZaicodeLayout,
  zaicodeLayoutGroupIcon,
  zaicodeLayoutGroupId,
  zaicodeLayoutGroupLabel,
  zaicodeLayoutRows,
  type ZaicodeLayoutBarId,
  type ZaicodeLayoutEntry,
  type ZaicodeLayoutGroupRef,
  type ZaicodeLayoutItemDef,
  type ZaicodeLayoutList,
  type ZaicodeLayoutShow,
} from "./zaicodeLayoutPrefs.js";
import { useZaicodeRelevantTools } from "./zaicodeLayoutRelevance.js";
import { useZaicodeRunningSessions } from "./zaicodeSidebarPrefs.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";

/**
 * T-802: draws one arranged bar. The bar's owner keeps its buttons -- it hands
 * over "draw tool <id>" -- and this decides which of them are out now, in which
 * order, under which group, as an icon, a word or both. A tool is drawn in one
 * place only, so moving it into a group never makes a second copy of the
 * command.
 */

/** Marks one arranged element; a right-click (or the Menu key) on it opens its own menu. */
export const ZAICODE_LAYOUT_ITEM_ATTRIBUTE = "data-zaicode-layout-item";

/** Tools a menu stays open for: they are pressed several times in a row. */
const REPEATED = new Set(["back", "forward", "focusCycle", "cycleArrows"]);

/** The press a name passes on to the button beside it. A menu button opens from the keyboard path: it ignores click(). */
function pressButtonOf(row: HTMLElement): void {
  const button = row.querySelector<HTMLButtonElement>("button:not(:disabled)");
  if (!button) return;
  if (button.getAttribute("aria-haspopup") === "menu") {
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  } else button.click();
}

function pressFromName(event: MouseEvent<HTMLElement>): void {
  if ((event.target as HTMLElement).closest("button, a, input, select")) return;
  // A menu or a panel opened from here is a React child but not inside this element.
  if (!event.currentTarget.contains(event.target as Node)) return;
  pressButtonOf(event.currentTarget);
}

/** A button as the operator wants it: the icon, its name, or both. The name presses the button. */
function ToolFace({
  node,
  show,
  label,
}: {
  node: ReactNode;
  show: ZaicodeLayoutShow;
  label: string;
}) {
  if (show === "icon") return <>{node}</>;
  return (
    <span
      className={cn(
        "relative flex min-h-7 cursor-pointer items-center text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground",
        show === "text" &&
          "border border-transparent px-1.5 [&_button]:sr-only has-[:focus-visible]:border-[var(--zaicode-highlight,var(--color-border-hover))]",
        show === "both" && "pr-1.5",
      )}
      data-zaicode-show={show}
      onClick={pressFromName}
    >
      {node}
      <span className="max-w-32 truncate whitespace-nowrap">{label}</span>
    </span>
  );
}

/** One line of a group's menu: the button itself and its name. */
function GroupRow({
  id,
  node,
  label,
  hint,
}: {
  id: string;
  node: ReactNode;
  label: string;
  hint: string;
}) {
  return (
    <div
      className="flex min-h-8 cursor-pointer items-center gap-1.5 pr-2 text-ui-sm text-foreground hover:bg-menu-hover"
      title={hint}
      {...{ [ZAICODE_LAYOUT_ITEM_ATTRIBUTE]: id }}
      onClick={pressFromName}
    >
      <span className="flex min-w-8 shrink-0 items-center justify-center">{node}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </div>
  );
}

interface GroupProps<T extends string> {
  entry: ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>;
  label: string;
  /** Something inside is switched on (or waiting): the group says so while it is folded. */
  active: boolean;
  tools: readonly { id: T; node: ReactNode; label: string; hint: string }[];
  side: "top" | "bottom" | "right";
  className?: string | undefined;
}

/** Closes the menu once a command ran; a switch or a menu button inside keeps it open. */
function closesMenu(event: MouseEvent<HTMLElement>): boolean {
  const button = (event.target as HTMLElement).closest("button");
  if (!button || !event.currentTarget.contains(button)) return false;
  const id =
    button
      .closest(`[${ZAICODE_LAYOUT_ITEM_ATTRIBUTE}]`)
      ?.getAttribute(ZAICODE_LAYOUT_ITEM_ATTRIBUTE) ?? "";
  return (
    !button.hasAttribute("aria-pressed") &&
    !button.hasAttribute("aria-haspopup") &&
    !REPEATED.has(id)
  );
}

const ACTIVE_MARK = (
  <span
    aria-hidden="true"
    className="absolute right-0.5 top-0.5 size-1.5 bg-[var(--color-success)]"
    data-zaicode-group-active
  />
);

/** A group on an icon row (header, footer, title bar). */
function IconGroup<T extends string>({
  bar,
  entry,
  label,
  active,
  tools,
  side,
  className,
}: GroupProps<T> & { bar: ZaicodeLayoutBarId }) {
  const [open, setOpen] = useState(false);
  const setGroupOpen = useZaicodeLayout((state) => state.setGroupOpen);
  const inline = entry.mode === "inline";
  const unfolded = inline ? Boolean(entry.open) : open;
  const show = entry.show ?? "icon";
  const button = (
    <Button
      type="button"
      variant="ghost"
      size={show === "icon" ? "icon-md" : "sm"}
      className={cn(
        "relative [app-region:no-drag]",
        show !== "icon" && "h-7 gap-1 px-1.5 text-ui-xs",
        unfolded && "bg-selected text-foreground",
        className,
      )}
      aria-label={label}
      aria-expanded={unfolded}
      data-zaicode-layout-group={zaicodeLayoutGroupId(entry.id)}
      {...(inline ? { onClick: () => setGroupOpen(bar, entry.id, !entry.open) } : {})}
    >
      {show !== "text" ? <ZaicodeIcon slot={zaicodeLayoutGroupIcon(entry)} /> : null}
      {show !== "icon" ? <span className="max-w-32 truncate">{label}</span> : null}
      {active && !unfolded ? ACTIVE_MARK : null}
    </Button>
  );
  if (inline) {
    return (
      <span className="flex items-center">
        <ControlHintTooltip title={label} side={side}>
          {button}
        </ControlHintTooltip>
        {entry.open
          ? tools.map((tool) => (
              <span
                key={tool.id}
                className="flex"
                {...{ [ZAICODE_LAYOUT_ITEM_ATTRIBUTE]: tool.id }}
              >
                {tool.node}
              </span>
            ))
          : null}
      </span>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ControlHintTooltip title={label} side={side}>
        <PopoverTrigger asChild>{button}</PopoverTrigger>
      </ControlHintTooltip>
      <PopoverContent
        side={side}
        align="start"
        className="max-h-[70vh] w-56 gap-0 overflow-y-auto p-1"
        aria-label={label}
        onClick={(event) => {
          if (closesMenu(event)) setOpen(false);
        }}
      >
        {tools.map((tool) => (
          <GroupRow
            key={tool.id}
            id={tool.id}
            node={tool.node}
            label={tool.label}
            hint={tool.hint}
          />
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** A group in the sidebar menu: one more line, its own lines under it or in a menu beside it. */
function LineGroup<T extends string>({
  bar,
  entry,
  label,
  active,
  tools,
}: GroupProps<T> & { bar: ZaicodeLayoutBarId }) {
  const [open, setOpen] = useState(false);
  const setGroupOpen = useZaicodeLayout((state) => state.setGroupOpen);
  const inline = entry.mode === "inline";
  const unfolded = inline ? Boolean(entry.open) : open;
  const show = entry.show ?? "both";
  const Arrow = inline && unfolded ? ChevronDown : ChevronRight;
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="lg"
      className={cn(
        "relative justify-start gap-2 text-foreground hover:bg-surface-hover hover:text-foreground",
        show === "icon" ? "w-auto" : "w-full",
        unfolded && !inline && "bg-selected",
      )}
      aria-label={label}
      aria-expanded={unfolded}
      title={label}
      data-zaicode-layout-group={zaicodeLayoutGroupId(entry.id)}
      {...(inline ? { onClick: () => setGroupOpen(bar, entry.id, !entry.open) } : {})}
    >
      {show !== "text" ? <ZaicodeIcon slot={zaicodeLayoutGroupIcon(entry)} /> : null}
      {show !== "icon" ? <span className="min-w-0 flex-1 truncate text-left">{label}</span> : null}
      <Arrow className="size-3.5 shrink-0 text-foreground-subtlest" />
      {active && !unfolded ? ACTIVE_MARK : null}
    </Button>
  );
  const lines = tools.map((tool) => (
    <div key={tool.id} className="flex w-full" {...{ [ZAICODE_LAYOUT_ITEM_ATTRIBUTE]: tool.id }}>
      {tool.node}
    </div>
  ));
  if (inline) {
    return (
      <>
        {button}
        {entry.open ? (
          <div className="flex w-full flex-col gap-1 pl-3" data-zaicode-group-lines>
            {lines}
          </div>
        ) : null}
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        className="max-h-[70vh] w-60 gap-0.5 overflow-y-auto p-1"
        aria-label={label}
        onClick={(event) => {
          if (closesMenu(event)) setOpen(false);
        }}
      >
        {lines}
      </PopoverContent>
    </Popover>
  );
}

/** A sidebar menu line drawn as its icon alone, or without its icon. */
const LINE_FACE: Record<ZaicodeLayoutShow, string> = {
  both: "w-full",
  text: "w-full [&_button_svg]:hidden",
  icon: "w-auto [&_button]:w-auto [&_button]:px-2 [&_button]:text-[0px] [&_button_*]:text-[0px]",
};

export interface ZaicodeLayoutBarItems {
  /** Ready for ZaicodeOverflowRow: pinned tools leave the row last, groups before them. */
  items: ZaicodeOverflowItem[];
  /** At least one ticked entry exists, on screen now or not. */
  anyTicked: boolean;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

export function useZaicodeLayoutBar<T extends string>(
  bar: ZaicodeLayoutBarId,
  render: (id: T) => ReactNode,
  {
    side = "bottom",
    groupClassName,
  }: { side?: "top" | "bottom"; groupClassName?: string | undefined } = {},
): ZaicodeLayoutBarItems {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const { key, defs } = ZAICODE_LAYOUT_BARS[bar];
  const list = useZaicodeLayout(
    (state) => state[key],
  ) as ZaicodeLayoutList<string> as ZaicodeLayoutList<T>;
  // T-134: a button can show only while sessions work, only while idle, or only on hover.
  const working = useZaicodeRunningSessions((state) => state.sessions.length);
  // SRC-113: Full view draws every ticked button, not only the ones this moment calls for.
  const view = useZaicodeUiPrefs((state) => state.actionView);
  const relevant = useZaicodeRelevantTools();
  const [hover, setHover] = useState(false);
  const defOf = (id: string) =>
    (defs as readonly ZaicodeLayoutItemDef<string>[]).find((def) => def.id === id);
  const toolOf = (entry: ZaicodeLayoutEntry<T>) => {
    const def = defOf(entry.id);
    return {
      id: entry.id,
      node: render(entry.id),
      label: entry.label ?? (def ? fmt(def.labelId) : entry.id),
      hint: def ? fmt(def.hintId) : "",
    };
  };
  const lines = bar === "nav";
  const items: ZaicodeOverflowItem[] = [];
  zaicodeLayoutRows(list, { working, hover, view, relevant }).forEach((row, index) => {
    const keep = row.entry.pinned ? 1000 - index : row.kind === "group" ? 500 - index : -index;
    if (row.kind === "tool") {
      const tool = toolOf(row.entry);
      if (tool.node === null || tool.node === undefined || tool.node === false) return;
      items.push({
        key: row.entry.id,
        keep,
        node: (
          <span
            key={row.entry.id}
            className={cn("flex", lines && LINE_FACE[row.entry.show ?? "both"])}
            {...{ [ZAICODE_LAYOUT_ITEM_ATTRIBUTE]: row.entry.id }}
          >
            {lines ? (
              tool.node
            ) : (
              <ToolFace node={tool.node} show={row.entry.show ?? "icon"} label={tool.label} />
            )}
          </span>
        ),
      });
      return;
    }
    const tools = row.tools
      .map(toolOf)
      .filter((tool) => tool.node !== null && tool.node !== undefined && tool.node !== false);
    if (tools.length === 0) return;
    const props = {
      bar,
      entry: row.entry,
      label: zaicodeLayoutGroupLabel(row.entry, fmt),
      active: tools.some((tool) => tool.id !== "saimail" && relevant.has(tool.id)),
      tools,
    };
    items.push({
      key: row.entry.id,
      keep,
      node: (
        <span
          key={row.entry.id}
          className={cn(
            "flex",
            lines && "flex-col items-start gap-1",
            lines && (row.entry.show === "icon" ? "w-auto" : "w-full"),
          )}
          {...{ [ZAICODE_LAYOUT_ITEM_ATTRIBUTE]: row.entry.id }}
        >
          {lines ? (
            <LineGroup {...props} side="right" />
          ) : (
            <IconGroup {...props} side={side} className={groupClassName} />
          )}
        </span>
      ),
    });
  });
  return {
    items,
    anyTicked: list.some((entry) => entry.visible),
    onPointerEnter: () => setHover(true),
    onPointerLeave: () => setHover(false),
  };
}
