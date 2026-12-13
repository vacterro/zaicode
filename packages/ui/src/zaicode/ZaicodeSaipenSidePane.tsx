/* eslint-disable max-lines -- ZAICODE SAIPEN side pane renders the protocol inspector sections from one parsed snapshot. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { ZAICODE_WAITING_COLOR, isZaicodeHumanBlocker } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useZaicodeSaipen, useZaicodeSaipenRefresh } from "./zaicodeSaipen.js";
import { useZaicodeSaipenTurnOn } from "./ZaicodeSaipenSwitchMenu.js";
import { useZaicodeSaipenOn } from "./zaicodeSaipenSwitch.js";
import { useZaicodeSecondNow } from "./zaicodeSecondClock.js";
import { useZaicodeProjectRuntime, zaicodeSaipenHeadline } from "./zaicodeProjectRuntime.js";
import {
  saipenBoardShares,
  type ZaicodeSaipenBoardTicket,
  type ZaicodeSaipenLogLine,
  type ZaicodeSaipenSection,
} from "./zaicodeSaipenModel.js";
import { ZaicodeWorkingIcon } from "./ZaicodeWorkingIcon.js";
import {
  filterZaicodeSaipenTickets,
  sortZaicodeLogLines,
  sortZaicodeSaipenTickets,
  type ZaicodeLogOrder,
  type ZaicodeTicketOrder,
} from "./zaicodeSaipenDetail.js";
import { useZaicodeRunningSessions } from "./zaicodeSidebarPrefs.js";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";
import { ZAICODE_SAIPEN_PANEL_LEVELS, useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * SAIPEN live protocol view for the right side pane: STATE, BOARD and LOG of
 * the active project, re-read whenever STATE.md moves (every SAIPEN
 * checkpoint), so the protocol can be watched as it lives. Read-only: agents
 * own `.saipen/` through the SAIPEN launcher.
 *
 * T-802: how much of it shows is the operator's choice. Summary: phase, task,
 * progress, blocker and the last event. Operational: plus the open tickets and
 * the recent events. Technical: STATE, BOARD and LOG in full, with the search.
 */

const OPEN_KEY = "zaicode-saipen-pane-open-v1";
type PaneSection = "state" | "board" | "log" | "done";
const DEFAULT_OPEN: Record<PaneSection, boolean> = { state: true, board: true, log: true, done: false };

function readOpen(): Record<PaneSection, boolean> {
  try {
    return { ...DEFAULT_OPEN, ...(JSON.parse(readZaicodeSetting(OPEN_KEY) ?? "{}") as object) };
  } catch {
    return { ...DEFAULT_OPEN };
  }
}

/** How many events the operational view lists. */
const RECENT_EVENTS = 12;

const LOG_ORDER_KEY = "zaicode-saipen-log-order-v1";

function readLogOrder(): ZaicodeLogOrder {
  try {
    return readZaicodeSetting(LOG_ORDER_KEY) === "newest-first" ? "newest-first" : "oldest-first";
  } catch {
    return "oldest-first";
  }
}

const TICKET_ORDER_KEY = "zaicode-saipen-ticket-order-v1";

function readTicketOrder(): ZaicodeTicketOrder {
  try {
    return readZaicodeSetting(TICKET_ORDER_KEY) === "board" ? "board" : "number";
  } catch {
    return "number";
  }
}

const FLASH_CSS = `
@keyframes zaicode-saipen-flash {
  from { background: color-mix(in srgb, var(--zaicode-highlight, var(--color-warning)) 28%, transparent); }
  to { background: transparent; }
}
[data-zaicode-saipen-new] { animation: zaicode-saipen-flash 2.4s ease-out 1; }
`;

const SECTION_META: Record<
  ZaicodeSaipenSection,
  { label: string; glyph: string; color: string; hintId: string; hint: string }
> = {
  DOING: {
    label: "DOING",
    glyph: "▶",
    color: "var(--zaicode-highlight, var(--color-warning))",
    hintId: "zaicode.saipenPane.sectionDoingHint",
    hint: "Claimed and being worked on",
  },
  TODO: { label: "TODO", glyph: "☐", color: "var(--color-foreground-subtle)", hintId: "zaicode.saipenPane.sectionTodoHint", hint: "Waiting to be picked up" },
  BLOCKED: {
    label: "BLOCKED",
    glyph: "⛔",
    color: "var(--color-destructive)",
    hintId: "zaicode.saipenPane.sectionBlockedHint",
    hint: "Needs a human or an outside fact",
  },
  DONE: { label: "DONE", glyph: "☑", color: "var(--color-success)", hintId: "zaicode.saipenPane.sectionDoneHint", hint: "Closed with evidence" },
};

const PRIORITY_COLOR: Record<string, string> = {
  P0: "var(--color-destructive)",
  P1: "var(--zaicode-highlight, var(--color-warning))",
  P2: "var(--color-foreground-subtle)",
  P3: "var(--color-foreground-subtlest)",
};

function tagColor(line: ZaicodeSaipenLogLine): string {
  const text = line.text.toUpperCase();
  if (/\bFAIL|BLOCK|REFUSE|ERROR\b/.test(text)) return "var(--color-destructive)";
  if (/\bPASS\b|finished|SHIP/.test(line.text)) return "var(--color-success)";
  if (line.tag === "DEC") return "var(--zaicode-highlight, var(--color-warning))";
  if (line.tag === "USR") return "var(--color-foreground)";
  return "var(--color-foreground-subtle)";
}

function isoAge(
  iso: string | null,
  now: number,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (!fmt) {
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
    if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
    return `${Math.round(seconds / 86_400)}d ago`;
  }
  if (seconds < 60) return fmt("zaicode.saipenPane.ageSecondsAgo", { seconds });
  if (seconds < 3600) return fmt("zaicode.saipenPane.ageMinutesAgo", { minutes: Math.round(seconds / 60) });
  if (seconds < 86_400) return fmt("zaicode.saipenPane.ageHoursAgo", { hours: Math.round(seconds / 3600) });
  return fmt("zaicode.saipenPane.ageDaysAgo", { days: Math.round(seconds / 86_400) });
}

function SectionHeader({
  open,
  onToggle,
  title,
  right,
}: {
  open: boolean;
  onToggle: () => void;
  title: ReactNode;
  right?: ReactNode;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="flex items-center gap-1 border-b border-border bg-card px-2 py-0.5 text-[10px] tracking-wide text-foreground-subtle">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-foreground"
        onClick={onToggle}
        aria-expanded={open}
      >
        <Chevron className="size-3 shrink-0" />
        {title}
      </button>
      {right}
    </div>
  );
}

function TicketRow({
  ticket,
  fresh,
  working,
}: {
  ticket: ZaicodeSaipenBoardTicket;
  fresh: boolean;
  working: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [expanded, setExpanded] = useState(false);
  const meta = SECTION_META[ticket.section];
  const detailFields = Object.entries(ticket.fields);
  return (
    <li data-zaicode-saipen-new={fresh ? "" : undefined}>
      <button
        type="button"
        className="flex w-full min-w-0 items-start gap-1.5 px-2 py-0.5 text-left hover:bg-hover"
        onClick={() => setExpanded((value) => !value)}
        title={ticket.fields.blocker ? fmt("zaicode.saipenPane.blockerTitle", { blocker: ticket.fields.blocker }) : fmt(meta.hintId)}
      >
        <span className="flex w-4 shrink-0 justify-center pt-px" style={{ color: meta.color }}>
          {ticket.section === "DOING" && working ? <ZaicodeWorkingIcon className="size-3.5" /> : meta.glyph}
        </span>
        <span className="shrink-0 tabular-nums text-foreground">{ticket.id}</span>
        {ticket.priority ? (
          <span
            className="shrink-0 border px-0.5 text-[10px] leading-3"
            style={{ borderColor: PRIORITY_COLOR[ticket.priority], color: PRIORITY_COLOR[ticket.priority] }}
          >
            {ticket.priority}
          </span>
        ) : null}
        <span
          className={cn(
            "min-w-0 flex-1",
            expanded ? "whitespace-normal break-words" : "truncate",
            ticket.section === "DONE" ? "text-foreground-subtle" : "text-foreground",
          )}
        >
          {ticket.title || "—"}
        </span>
      </button>
      {expanded && detailFields.length > 0 ? (
        <dl className="ml-7 mr-2 mb-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 border-l border-border pl-2 text-[11px]">
          {detailFields.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-foreground-subtlest">{key}</dt>
              <dd
                className={cn(
                  "min-w-0 break-words",
                  key === "blocker" ? "text-destructive" : "text-foreground-subtle",
                )}
              >
                {value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </li>
  );
}

export function ZaicodeSaipenSidePane({
  workspacePath,
  workspaceIdentity,
  className,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const saipen = useZaicodeSaipen(workspacePath, workspaceIdentity);
  const saipenOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity);
  const turnSaipenOn = useZaicodeSaipenTurnOn({ workspacePath, workspaceIdentity });
  const recheck = useZaicodeSaipenRefresh(workspacePath, workspaceIdentity);
  const runtime = useZaicodeProjectRuntime(workspacePath, workspaceIdentity, saipen);
  // T-41: the header lines print SAIPEN's projection when it answered.
  const headline = zaicodeSaipenHeadline(saipen);
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const projectWorking = useZaicodeRunningSessions((state) =>
    state.sessions.some((session) => session.workspaceKey === workspaceKey),
  );
  const [open, setOpen] = useState(readOpen);
  const [follow, setFollow] = useState(true);
  const [logOrder, setLogOrder] = useState<ZaicodeLogOrder>(readLogOrder);
  const [ticketOrder, setTicketOrder] = useState<ZaicodeTicketOrder>(readTicketOrder);
  const [findQuery, setFindQuery] = useState("");
  const level = useZaicodeUiPrefs((state) => state.saipenPanelLevel);
  const updateUiPrefs = useZaicodeUiPrefs((state) => state.update);
  const technical = level === "technical";
  // SRC-610:R001: the window's one shared, visibility-aware clock.
  const now = useZaicodeSecondNow(true);
  const [changedAt, setChangedAt] = useState<number | null>(null);
  const seenEventsRef = useRef<Set<string> | null>(null);
  const seenTicketsRef = useRef<Map<string, ZaicodeSaipenSection> | null>(null);
  const logRef = useRef<HTMLOListElement | null>(null);
  const projectName = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? workspacePath;

  const toggle = (section: PaneSection) =>
    setOpen((current) => {
      const next = { ...current, [section]: !current[section] };
      try {
        localStorage.setItem(OPEN_KEY, JSON.stringify(next));
      } catch {
        // View preference only.
      }
      return next;
    });

  const detail = saipen?.detail;
  // New events / tickets that moved since the previous snapshot flash once.
  const fresh = useMemo(() => {
    const events = new Set<string>();
    const tickets = new Set<string>();
    if (!detail) return { events, tickets };
    const seenEvents = seenEventsRef.current;
    const seenTickets = seenTicketsRef.current;
    if (seenEvents) for (const line of detail.log) if (!seenEvents.has(line.key)) events.add(line.key);
    if (seenTickets) {
      for (const ticket of detail.tickets) {
        if (seenTickets.get(ticket.id) !== ticket.section) tickets.add(ticket.id);
      }
    }
    return { events, tickets };
  }, [detail]);
  useEffect(() => {
    if (!detail) return;
    if (seenEventsRef.current && (fresh.events.size > 0 || fresh.tickets.size > 0)) {
      setChangedAt(Date.now());
    }
    seenEventsRef.current = new Set(detail.log.map((line) => line.key));
    seenTicketsRef.current = new Map(detail.tickets.map((ticket) => [ticket.id, ticket.section]));
  }, [detail, fresh]);
  useEffect(() => {
    // "follow" keeps the newest event in view: at the bottom oldest-first, at the top newest-first.
    if (follow && logRef.current) logRef.current.scrollTop = logOrder === "newest-first" ? 0 : logRef.current.scrollHeight;
  }, [detail?.log, follow, open.log, logOrder]);
  const flipLogOrder = () =>
    setLogOrder((current) => {
      const next: ZaicodeLogOrder = current === "newest-first" ? "oldest-first" : "newest-first";
      try {
        localStorage.setItem(LOG_ORDER_KEY, next);
      } catch {
        // View preference only.
      }
      return next;
    });
  const flipTicketOrder = () =>
    setTicketOrder((current) => {
      const next: ZaicodeTicketOrder = current === "number" ? "board" : "number";
      try {
        localStorage.setItem(TICKET_ORDER_KEY, next);
      } catch {
        // View preference only.
      }
      return next;
    });

if (!saipen || saipen.readError) {
      return (
        <div className={cn("flex h-full min-h-0 flex-col items-center justify-center gap-2 p-4 text-ui-xs", className)}>
          <span className="text-foreground-subtle">SAIPEN · {projectName}</span>
          {!saipenOn ? (
            <>
              <span className="text-foreground-subtlest">{fmt("zaicode.saipenSwitch.offNote")}</span>
              <button
                type="button"
                className="border border-border px-2 py-0.5 text-foreground hover:bg-hover"
                title={fmt("zaicode.saipenSwitch.turnOnHint")}
                onClick={() => void turnSaipenOn()}
              >
                {fmt("zaicode.saipenSwitch.turnOn")}
              </button>
            </>
          ) : saipen?.readError ? (
            // SRC-114: this used to say "no .saipen/ memory yet" for a directory
            // that was there and could not be read. A pane that says nothing
            // useful is indistinguishable from a pane that is not working.
            <>
              <span className="text-destructive">{fmt("zaicode.saipenPane.cannotRead")}</span>
              <span className="max-w-full break-words text-center text-foreground-subtlest">
                {saipen.readError}
              </span>
              <button
                type="button"
                className="border border-border px-2 py-0.5 text-foreground hover:bg-hover"
                onClick={recheck}
              >
                {fmt("zaicode.saipenPane.retry")}
              </button>
            </>
          ) : (
            <>
              <span className="text-foreground-subtlest">{fmt("zaicode.saipenPane.noMemory")}</span>
              <span className="text-foreground-subtlest">{fmt("zaicode.saipenPane.initHint")}</span>
            </>
          )}
        </div>
      );
    }

  const shares = saipenBoardShares(saipen);
  const chipColor = runtime?.color ?? null;
  // SRC-049: find a ticket by id/text, sections sorted by the ticket number by default.
  const allTickets = detail?.tickets ?? [];
  const tickets = sortZaicodeSaipenTickets(filterZaicodeSaipenTickets(allTickets, technical ? findQuery : ""), ticketOrder);
  const bySection = (section: ZaicodeSaipenSection) => tickets.filter((ticket) => ticket.section === section);
  const done = bySection("DONE");
  const log = technical
    ? sortZaicodeLogLines(detail?.log ?? [], logOrder)
    : sortZaicodeLogLines(detail?.log ?? [], "newest-first").slice(0, level === "summary" ? 1 : RECENT_EVENTS);
  const stateFields = detail?.state ?? [];
  const ageOfState = isoAge(saipen.updated, now, fmt);
  const live = changedAt !== null && now - changedAt < 15_000;
  const total = saipen.counts.doing + saipen.counts.todo + saipen.counts.done + saipen.counts.blocked;
  const lastEvent = stateFields.find(([key]) => key === "last_event")?.[1];

  return (
    <div
      className={cn("flex h-full min-h-0 flex-col bg-background text-ui-xs", className)}
      data-zaicode-saipen-pane
    >
      <style>{FLASH_CSS}</style>
      {/* Header: project, live pulse, protocol clock */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
        <strong className="font-normal text-foreground">SAIPEN</strong>
        <span className="min-w-0 truncate text-foreground-subtle" title={workspacePath}>
          {projectName}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1 text-foreground-subtlest" title={fmt("zaicode.saipenPane.rereadTitle")}>
          <span
            className={cn("size-2 border border-black", projectWorking && "animate-pulse")}
            style={{
              background: projectWorking
                ? "var(--color-success)"
                : live
                  ? "var(--zaicode-highlight, var(--color-warning))"
                  : "var(--color-foreground-subtlest)",
            }}
          />
          {projectWorking ? fmt("zaicode.saipenPane.liveWord") : fmt("zaicode.saipenPane.idleWord")}
          {ageOfState ? ` · ${ageOfState}` : ""}
        </span>
      </div>

      {/* Summary: phase chip, ticket, next action, progress */}
      <div className="flex shrink-0 flex-col gap-1 border-b border-border px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="shrink-0 border px-1 tabular-nums"
            style={
              chipColor
                ? {
                    borderColor: chipColor,
                    color: `color-mix(in srgb, ${chipColor} 70%, var(--color-foreground))`,
                    background: `color-mix(in srgb, ${chipColor} 14%, transparent)`,
                  }
                : undefined
            }
            title={runtime ? `${runtime.verdict.label}: ${runtime.verdict.reason}` : undefined}
          >
            {headline?.phase ?? "IDLE"}
          </span>
          <span className="shrink-0 text-foreground">{headline?.task && headline.task !== "none" ? headline.task : fmt("zaicode.saipenPane.noTicket")}</span>
          <span className="min-w-0 flex-1 truncate text-foreground-subtle" title={headline?.nextAction ?? undefined}>
            → {headline?.nextAction ?? "—"}
          </span>
        </div>
        {headline?.blocker ? (
          isZaicodeHumanBlocker(headline.blocker) ? (
            <div className="border px-1" style={{ borderColor: ZAICODE_WAITING_COLOR, color: ZAICODE_WAITING_COLOR }} title={headline.blocker} data-zaicode-human-wait>
              {fmt("zaicode.saipenPane.waitingForYou", { blocker: headline.blocker })}
            </div>
          ) : (
            <div className="border border-destructive px-1 text-destructive" title={headline.blocker}>
              {fmt("zaicode.saipenPane.blockerLine", { blocker: headline.blocker })}
            </div>
          )
        ) : null}
        {shares ? (
          <div className="flex items-center gap-2">
            <span className="flex h-2 min-w-0 flex-1 border border-border" title={fmt("zaicode.saipenPane.sharesTitle")}>
              <span style={{ width: `${shares.done * 100}%`, background: "var(--color-success)" }} />
              <span style={{ width: `${shares.todo * 100}%`, background: "var(--color-warning)" }} />
              <span style={{ width: `${shares.human * 100}%`, background: ZAICODE_WAITING_COLOR }} />
              <span style={{ width: `${shares.blocked * 100}%`, background: "var(--color-destructive)" }} />
            </span>
            <span className="shrink-0 tabular-nums text-foreground-subtle">
              {saipen.counts.done}/{total}
            </span>
          </div>
        ) : null}
        <div className="flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate text-foreground-subtlest">
            {fmt("zaicode.saipenPane.boardCountsLine", { doing: saipen.counts.doing, todo: saipen.counts.todo, blocked: saipen.counts.blocked }).replace(/^·\s*/, "")}
          </span>
          <span className="flex shrink-0 gap-px" role="radiogroup" aria-label={fmt("zaicode.saipenPane.level")}>
            {ZAICODE_SAIPEN_PANEL_LEVELS.map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={level === value}
                title={fmt(`zaicode.saipenPane.level.${value}Hint`)}
                data-zaicode-saipen-level={value}
                className={cn(
                  "border px-1 leading-4",
                  level === value
                    ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                    : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
                )}
                onClick={() => updateUiPrefs({ saipenPanelLevel: value })}
              >
                {fmt(`zaicode.saipenPane.level.${value}`)}
              </button>
            ))}
          </span>
        </div>
      </div>

      {/* Find: tickets by id or text (SRC-049), plus the section sort order */}
      {technical ? <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1">
        <input
          value={findQuery}
          onChange={(event) => setFindQuery(event.target.value)}
          placeholder={fmt("zaicode.saipenPane.findPlaceholder")}
          aria-label={fmt("zaicode.saipenPane.findLabel")}
          data-zaicode-saipen-find
          className="min-w-0 flex-1 border border-border bg-background px-1 py-px text-ui-xs text-foreground placeholder:text-foreground-subtlest focus:outline-none focus-visible:border-foreground"
        />
        {findQuery ? (
          <>
            <span className="shrink-0 tabular-nums text-foreground-subtlest" title={fmt("zaicode.saipenPane.matchingTitle")}>
              {tickets.length}/{allTickets.length}
            </span>
            <button
              type="button"
              className="shrink-0 border border-border px-1 text-foreground-subtle hover:text-foreground"
              title={fmt("zaicode.saipenPane.clearFindTitle")}
              aria-label={fmt("zaicode.saipenPane.clearFindTitle")}
              onClick={() => setFindQuery("")}
            >
              ×
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="shrink-0 border border-border px-1 text-foreground-subtle hover:text-foreground"
          title={fmt("zaicode.saipenPane.ticketOrderTitle")}
          aria-label={ticketOrder === "number" ? fmt("zaicode.saipenPane.ticketOrderNumberLabel") : fmt("zaicode.saipenPane.ticketOrderBoardLabel")}
          data-zaicode-ticket-order={ticketOrder}
          onClick={flipTicketOrder}
        >
          {ticketOrder === "number" ? "T-1…9" : fmt("zaicode.saipenSidePane.board")}
        </button>
      </div> : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* STATE */}
        {technical ? <SectionHeader
          open={open.state}
          onToggle={() => toggle("state")}
          title={<>STATE{lastEvent ? <span className="text-foreground-subtlest"> · {lastEvent}</span> : null}</>}
        /> : null}
        {technical && open.state ? (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 px-2 py-1 text-[11px]">
            {stateFields.map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="text-foreground-subtlest">{key}</dt>
                <dd
                  className={cn(
                    "min-w-0 truncate",
                    key === "blocker" && value !== "none" ? "text-destructive" : "text-foreground-subtle",
                    key === "phase" && "text-foreground",
                  )}
                  title={value}
                >
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}

        {/* BOARD */}
        {level === "summary" ? null : <SectionHeader
          open={open.board}
          onToggle={() => toggle("board")}
          title={
            <>
              BOARD
              <span className="text-foreground-subtlest">
                {" "}
                {" "}
                {fmt("zaicode.saipenPane.boardCountsLine", { doing: saipen.counts.doing, todo: saipen.counts.todo, blocked: saipen.counts.blocked })}
              </span>
            </>
          }
        />}
        {level !== "summary" && open.board ? (
          <div className="py-0.5">
            {(["DOING", "TODO", "BLOCKED"] as const).map((section) => {
              const rows = bySection(section);
              const meta = SECTION_META[section];
              // Outside the technical view an empty section says nothing the counts above do not.
              if (!technical && rows.length === 0) return null;
              return (
                <div key={section}>
                  <div className="flex items-center gap-1 px-2 pt-1 text-[10px] tracking-wide" style={{ color: meta.color }}>
                    {meta.label}
                    <span className="text-foreground-subtlest">({rows.length})</span>
                  </div>
                  {rows.length === 0 ? (
                    <div className="px-2 pl-7 text-foreground-subtlest">—</div>
                  ) : (
                    <ul>
                      {rows.map((ticket) => (
                        <TicketRow
                          key={ticket.id}
                          ticket={ticket}
                          fresh={fresh.tickets.has(ticket.id)}
                          working={projectWorking}
                        />
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
            {technical ? <button
              type="button"
              className="flex w-full items-center gap-1 px-2 pt-1 text-left text-[10px] tracking-wide hover:text-foreground"
              style={{ color: SECTION_META.DONE.color }}
              onClick={() => toggle("done")}
              aria-expanded={open.done}
            >
              {open.done ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              DONE <span className="text-foreground-subtlest">({done.length})</span>
              {!open.done && done[0] ? (
                <span className="min-w-0 truncate text-foreground-subtlest normal-case">
                  {fmt("zaicode.saipenPane.lastDoneLine", { id: done[0].id, title: done[0].title })}
                </span>
              ) : null}
            </button> : null}
            {technical && open.done ? (
              <ul>
                {done.map((ticket) => (
                  <TicketRow
                    key={ticket.id}
                    ticket={ticket}
                    fresh={fresh.tickets.has(ticket.id)}
                    working={false}
                  />
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {/* LOG */}
        {level === "summary" ? null : <SectionHeader
          open={open.log}
          onToggle={() => toggle("log")}
          title={
            <>
              {technical ? "LOG" : fmt("zaicode.saipenPane.recentEvents")}{" "}
              <span className="text-foreground-subtlest">{fmt("zaicode.saipenPane.logLastLine", { count: log.length })}</span>
            </>
          }
          right={
            open.log && technical ? (
              <span className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  className="border border-border px-1 text-foreground-subtle hover:text-foreground"
                  title={fmt("zaicode.saipenPane.logOrderTitle")}
                  aria-label={logOrder === "newest-first" ? fmt("zaicode.saipenPane.logOrderNewestLabel") : fmt("zaicode.saipenPane.logOrderOldestLabel")}
                  data-zaicode-log-order={logOrder}
                  onClick={flipLogOrder}
                >
                  {logOrder === "newest-first" ? fmt("zaicode.saipenPane.newestFirst") : fmt("zaicode.saipenPane.oldestFirst")}
                </button>
                <label className="flex shrink-0 items-center gap-1 text-foreground-subtlest cursor-pointer select-none" title={fmt("zaicode.saipenPane.followTitle")}>
                  <Checkbox checked={follow} onCheckedChange={(val) => setFollow(Boolean(val))} />
                  {fmt("zaicode.saipenPane.followLabel")}
                </label>
              </span>
            ) : null
          }
        />}
        {level === "summary" || open.log ? (
          <ol ref={technical ? logRef : undefined} className="max-h-[50vh] overflow-y-auto py-0.5 font-mono text-[11px] leading-4">
            {log.map((line) => (
              <li
                key={line.key}
                className="flex min-w-0 gap-1.5 px-2 hover:bg-hover"
                data-zaicode-saipen-new={fresh.events.has(line.key) ? "" : undefined}
                title={[line.date, line.time, line.event, line.ticket, line.agent ? `agent ${line.agent}` : null]
                  .filter(Boolean)
                  .join(" · ")}
              >
                <span className="shrink-0 tabular-nums text-foreground-subtlest">{line.time ?? "--:--"}</span>
                {line.ticket ? <span className="shrink-0 text-foreground-subtle">{line.ticket}</span> : null}
                {line.tag ? (
                  <span className="shrink-0" style={{ color: tagColor(line) }}>
                    {line.tag}
                  </span>
                ) : null}
                <span className="min-w-0 flex-1 break-words text-foreground-subtle">{line.text}</span>
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    </div>
  );
}
