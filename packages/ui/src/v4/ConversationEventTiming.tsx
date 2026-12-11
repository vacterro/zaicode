import { memo, useState, useSyncExternalStore } from "react";
import type { ToolCallRow } from "@zcode/shared/zcode-protocol-v4";
import { isZaicodeProductMode } from "@zcode/shared";
import { useZaicodeSidebarPrefs } from "@/zaicode/zaicodeSidebarPrefs.js";

// SRC-556 / T-741: ONE shared visibility-aware clock for every active event.
// Completed events never subscribe; one tick repaints the active rows only.
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let now = 0;
const readClock = () => now;
const noClock = () => 0;
const idleSubscribe = () => () => {};

export function readZaicodeEventClock(): number {
  return now;
}

export function getZaicodeEventClockListenerCount(): number {
  return listeners.size;
}

export function tickZaicodeEventClock(at: number = Date.now()): void {
  now = at;
  for (const listener of listeners) listener();
}

function syncClock() {
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
  if (listeners.size === 0 || (typeof document !== "undefined" && document.hidden)) return;
  tickZaicodeEventClock();
  timer = setInterval(tickZaicodeEventClock, 1_000);
}

export function subscribeZaicodeEventClock(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    document.addEventListener("visibilitychange", syncClock);
    syncClock();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      document.removeEventListener("visibilitychange", syncClock);
      syncClock();
    }
  };
}

/** Subscribe to the shared clock only while the event is genuinely active. */
export function useZaicodeEventNow(live: boolean): number {
  return useSyncExternalStore(
    live ? subscribeZaicodeEventClock : idleSubscribe,
    live ? readClock : noClock,
    noClock,
  );
}

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const date = new Intl.DateTimeFormat(undefined, { month: "2-digit", day: "2-digit" });
const dateWithYear = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "2-digit", day: "2-digit" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "long" });

const pad = (value: number): string => String(value).padStart(2, "0");

/**
 * Compact elapsed text for a timeline column (SRC-551 §5):
 * `125ms`, `8.4s`, `42s`, `3m 18s`, `1h 24m 08s`, `1d 03h 18m`.
 */
export function formatEventElapsed(ms: number): string {
  if (ms < 1_000) return `${Math.floor(ms)}ms`;
  if (ms < 60_000) {
    const seconds = ms / 1_000;
    return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
  }
  const totalMinutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  if (totalMinutes < 60) return `${totalMinutes}m ${pad(seconds)}s`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return `${totalHours}h ${pad(minutes)}m ${pad(seconds)}s`;
  return `${Math.floor(totalHours / 24)}d ${pad(totalHours % 24)}h ${pad(minutes)}m`;
}

export const ConversationEventTiming = memo(function ConversationEventTiming({
  initializedAt, startedAt, endedAt, active = false, status, spanMsOverride,
}: {
  initializedAt: number;
  startedAt?: number;
  endedAt?: number;
  active?: boolean;
  status?: string;
  /** SRC-556: the owner already resolved this event's authoritative span. The
   * column paints that exact number instead of re-deriving it. */
  spanMsOverride?: number;
}) {
  const enabled = isZaicodeProductMode();
  // SRC-551 §14: the operator chooses which recorded columns are painted.
  // Measurement never changes; only visibility does.
  const displayMode = useZaicodeSidebarPrefs((state) => state.timingDisplay);
  const live = enabled && active && endedAt === undefined;
  const current = useZaicodeEventNow(live);
  const initial = new Date(initializedAt);
  if (!enabled || displayMode === "off" || !Number.isFinite(initial.getTime())) return null;
  const started = startedAt !== undefined && Number.isFinite(new Date(startedAt).getTime()) ? startedAt : undefined;
  const ended = endedAt !== undefined && Number.isFinite(new Date(endedAt).getTime()) ? endedAt : undefined;
  // SRC-556: a terminal event keeps its recorded end; only while it is genuinely
  // active and has no end does the shared clock supply the moving boundary.
  const end = ended ?? (live && current > 0 ? current : undefined);
  const from = started ?? initializedAt;
  const duration =
    spanMsOverride !== undefined && Number.isFinite(spanMsOverride) && spanMsOverride >= 0
      ? formatEventElapsed(spanMsOverride)
      : end !== undefined && end >= from
        ? formatEventElapsed(end - from)
        : "";
  // An instantaneous event has no measurable duration: it still shows its
  // timestamp in elapsed-only mode instead of a misleading empty column.
  const showStart = displayMode !== "elapsed" || duration === "";
  const showDuration = displayMode !== "start" && duration !== "";
  const showDate = displayMode === "detailed" || initial.toDateString() !== new Date().toDateString();
  const inlineDate = displayMode === "detailed" ? dateWithYear.format(initial) : date.format(initial);
  const details = [
    `Initialized ${full.format(initial)}`,
    ...(started !== undefined && started !== initializedAt ? [`Started ${full.format(started)}`] : []),
    ...(ended !== undefined ? [`Ended ${full.format(ended)}`] : []),
    ...(status ? [status] : []),
  ].join("\n");
  return (
    <span
      data-testid="zaicode-event-timing"
      data-timing-display={displayMode}
      className="inline-grid shrink-0 grid-cols-[14ch_8ch] items-baseline gap-2 whitespace-nowrap text-right text-ui-xs tabular-nums text-[var(--color-foreground-subtle)]"
      data-zaicode-pixel-snap
      aria-label={duration ? `${details}\nElapsed ${duration}` : details}
      title={details}
    >
      {showStart ? (
        <time dateTime={initial.toISOString()}>
          {showDate ? `${inlineDate} ` : ""}{time.format(initial)}
        </time>
      ) : <span aria-hidden="true" />}
      {showDuration ? <span>{duration}</span> : null}
    </span>
  );
});

export function ConversationToolTiming({ row }: { row: ToolCallRow }) {
  return (
    <ConversationEventTiming
      initializedAt={row.createdAt}
      startedAt={row.startedAt}
      endedAt={row.endedAt}
      status={row.status}
      active={row.status === "running" || row.status === "inputStreaming" || row.status === "pendingApproval"}
    />
  );
}

export function ConversationGroupedToolTiming({ rows }: { rows: readonly ToolCallRow[] }) {
  const [open, setOpen] = useState(false);
  if (!isZaicodeProductMode() || rows.length === 0) return null;
  return (
    <details className="text-ui-xs text-[var(--color-foreground-subtle)]"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">Tool event timing</summary>
      {open ? rows.map((row) => (
        <div key={row.rowId} className="flex items-baseline justify-between gap-2">
          <span className="min-w-0 truncate">{row.toolName}</span>
          <ConversationToolTiming row={row} />
        </div>
      )) : null}
    </details>
  );
}
