/**
 * Carries one tool call's recorded stamps down to the summary row.
 *
 * The 41 tool renderers build `ToolLayout` themselves and none of them own the
 * timestamps; the row component that dispatches them does. A context keeps the
 * fact flowing to the summary line without threading a prop through every
 * renderer (and without a second place that could disagree about which call is
 * being shown).
 *
 * Outside a provider -- the permission dialog reuses `ToolLayout` -- there is
 * no call to describe, so the label renders nothing rather than a zeroed row.
 */

import { createContext, useContext } from "react";
import { zaicodeActiveText } from "@/i18n/activeText.js";
import { useZaicodeEventNow } from "@/v4/ConversationEventTiming.js";
import { useZaicodeSidebarPrefs } from "@/zaicode/zaicodeSidebarPrefs.js";
import type { ToolTimingInlineInput } from "@/ToolCallBlocks/toolTimingInline.js";
import { formatToolTimingDisplay, formatToolTimingInline } from "@/ToolCallBlocks/toolTimingInline.js";

const ToolTimingContext = createContext<ToolTimingInlineInput | null>(null);

export const ToolTimingInlineProvider = ToolTimingContext.Provider;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function ToolTimingInlineLabel({ className }: { className?: string }) {
  const timing = useContext(ToolTimingContext);
  const displayMode = useZaicodeSidebarPrefs((state) => state.timingDisplay);
  const startedAt = timing?.startedAt;
  // SRC-556: share ONE visibility-aware clock and never tick a terminal row
  // even when its completedAt stamp is absent.
  const running =
    displayMode !== "off" &&
    finite(startedAt) &&
    !finite(timing?.completedAt) &&
    timing?.active !== false;
  const now = useZaicodeEventNow(running);
  const timingText = timing === null ? null : formatToolTimingInline(timing, now);
  if (timingText === null) return null;
  const shown = formatToolTimingDisplay(timingText, displayMode);
  if (shown === null) return null;
  return (
    <span
      data-testid="tool-timing-inline"
      data-tool-timing-state={timingText.running ? "running" : "terminal"}
      data-timing-display={displayMode}
      className={
        className ??
        "shrink-0 whitespace-nowrap font-mono text-ui-xs tabular-nums text-foreground-subtlest"
      }
      title={[
        zaicodeActiveText("zaicode.eventTiming.started", { time: timingText.start }),
        ...(timingText.elapsed
          ? [zaicodeActiveText("zaicode.eventTiming.elapsed", { time: timingText.elapsed })]
          : []),
      ].join(" · ")}
    >
      {shown}
    </span>
  );
}
