import { Ellipsis } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { ZAICODE_OVERFLOW_UNKNOWN_WIDTH, zaicodeOverflowHidden } from "./zaicodeOverflow.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export interface ZaicodeOverflowItem {
  key: string;
  node: ReactNode;
  /** Higher stays in the row longer. Default: the trailing items leave first. */
  keep?: number;
}

const MORE_BUTTON_WIDTH = 28;

/**
 * A row of icon buttons that never clips one (SRC-035): whatever does not
 * fit the width it gets moves into a "⋯" panel at the end of the row (the
 * trailing items first, or the lowest `keep`), and comes back as soon as there
 * is room again. Items are rendered once (in the row or in the open panel), so
 * their own state and menus keep working.
 * Place it in a slot that can shrink (`min-w-0`, `flex-1` or a fixed width).
 */
export function ZaicodeOverflowRow({
  items,
  gap = 2,
  className,
  moreTitle = "More",
}: {
  items: readonly ZaicodeOverflowItem[];
  /** Pixels between items. */
  gap?: number;
  className?: string;
  moreTitle?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const outerRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const widths = useRef(new Map<string, number>());
  const [hiddenKeys, setHiddenKeys] = useState("");
  const [width, setWidth] = useState(0);
  // Bumped when an item's measured width changes.
  const [measuredVersion, setMeasuredVersion] = useState(0);
  const [open, setOpen] = useState(false);

  // T-810: sizes arrive from a ResizeObserver (delivered after layout) for the
  // row and for every item, never from a read after each render. The rows sit
  // in headers that re-render every second; reading every item's offsetWidth
  // after each of those renders forced a synchronous layout each time and was
  // the largest own cost of the renderer while an agent turn ran.
  useLayoutEffect(() => {
    const outer = outerRef.current;
    const row = rowRef.current;
    if (!outer || !row) return;
    const record = (element: Element, box?: readonly ResizeObserverSize[]): boolean => {
      const key = (element as HTMLElement).dataset.overflowKey;
      if (!key) return false;
      // The observer hands over the border box; reading offsetWidth there
      // forced a fresh layout whenever another observer had changed the page.
      const size = box?.[0] ? Math.round(box[0].inlineSize) : (element as HTMLElement).offsetWidth;
      if (widths.current.get(key) === size) return false;
      widths.current.set(key, size);
      return true;
    };
    // The first decision happens before the first paint, as before.
    for (const child of Array.from(row.children)) record(child);
    setWidth(outer.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        if (entry.target === outer) setWidth(outer.clientWidth);
        else if (record(entry.target, entry.borderBoxSize)) changed = true;
      }
      // Not flushed synchronously: a re-shown item observed inside this
      // callback would raise a ResizeObserver loop error. A grown item can
      // therefore stay clipped for one frame before it moves to the panel.
      if (changed) setMeasuredVersion((version) => version + 1);
    });
    sizes.observe(outer);
    for (const child of Array.from(row.children)) sizes.observe(child);
    // Items enter and leave the row (they move to and from the ⋯ panel).
    const children = new MutationObserver((records) => {
      for (const change of records) {
        for (const node of Array.from(change.addedNodes)) {
          if (node.nodeType === Node.ELEMENT_NODE) sizes.observe(node as Element);
        }
        for (const node of Array.from(change.removedNodes)) {
          if (node.nodeType === Node.ELEMENT_NODE) sizes.unobserve(node as Element);
        }
      }
    });
    children.observe(row, { childList: true });
    return () => {
      sizes.disconnect();
      children.disconnect();
    };
  }, []);

  // The decision depends only on the item keys and order, their keep ranks,
  // the measured widths and the row width.
  const signature = items.map((item) => `${item.key}\u0001${item.keep ?? ""}`).join("\u0000");
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // Without a ResizeObserver nothing reports size changes: decide after every
  // render and measure every item, as before T-810.
  const observed = typeof ResizeObserver !== "undefined";
  const everyRender = observed ? 0 : {};
  useLayoutEffect(() => {
    // A key seen for the first time is measured now, so its first decision is
    // made before the paint; later size changes come from the observer.
    const row = rowRef.current;
    if (row) {
      for (const child of Array.from(row.children)) {
        const key = (child as HTMLElement).dataset.overflowKey;
        if (key && (!observed || !widths.current.has(key))) {
          widths.current.set(key, (child as HTMLElement).offsetWidth);
        }
      }
    }
    if (width <= 0) return;
    const current = itemsRef.current;
    const measured = current.map((item) => widths.current.get(item.key) ?? ZAICODE_OVERFLOW_UNKNOWN_WIDTH);
    const keep = current.map((item, index) => item.keep ?? -index);
    const flags = zaicodeOverflowHidden(measured, keep, width, gap, MORE_BUTTON_WIDTH);
    const next = current.filter((_, index) => flags[index]).map((item) => item.key).join("\n");
    setHiddenKeys((previous) => (previous === next ? previous : next));
  }, [signature, width, gap, measuredVersion, observed, everyRender]);

  const hiddenSet = new Set(hiddenKeys ? hiddenKeys.split("\n") : []);
  const shown = items.filter((item) => !hiddenSet.has(item.key));
  const hidden = items.filter((item) => hiddenSet.has(item.key));
  return (
    <div ref={outerRef} className={cn("flex min-w-0 items-center overflow-hidden", className)} data-zaicode-overflow-row>
      <div ref={rowRef} className="flex min-w-0 items-center" style={{ gap }}>
        {shown.map((item) => (
          <span key={item.key} data-overflow-key={item.key} className="flex shrink-0 items-center">
            {item.node}
          </span>
        ))}
      </div>
      {hidden.length > 0 ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-md"
              className="ml-0.5 shrink-0 [app-region:no-drag]"
              aria-label={`${moreTitle} (${hidden.length})`}
              title={fmt("zaicode.overflowRow.moreTitle", { base: moreTitle, count: hidden.length })}
              data-zaicode-overflow-more
            >
              <Ellipsis className="size-4" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" side="bottom" className="w-auto max-w-[260px] flex-row flex-wrap gap-0.5 p-1">
            {hidden.map((item) => (
              <span key={item.key} className="flex shrink-0 items-center">
                {item.node}
              </span>
            ))}
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}
