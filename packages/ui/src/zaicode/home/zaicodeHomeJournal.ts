import { create } from "zustand";

/**
 * SAIHOME's local event journal (T-56). notifyZaicode() is the one place
 * every ZAICODE app event passes through (quota refilled / low, schedule
 * fired / missed, free model added, turn finished / failed, question,
 * SAIMAIL letter); it records the work-relevant ones here before any card
 * or quiet-hours filter, so the timeline shows what happened, not only what
 * was shown. Local only, newest 80 kept.
 */

export interface ZaicodeHomeJournalEvent {
  scenario: string;
  at: number;
  title: string;
  body: string;
  /**
   * How many identical consecutive events this entry stands for (T-709).
   * A failing retry loop recorded the same "Turn failed" line dozens of times,
   * which filled the Agents timeline with identical cards; one entry with a
   * count says the same thing once. Absent means one.
   */
  count?: number;
}

/**
 * Identical consecutive events inside this window collapse into one entry
 * (T-709). Ten minutes is long enough to cover a retry storm, short enough that
 * a genuinely new failure after a pause still appears as its own event.
 */
export const ZAICODE_HOME_JOURNAL_COALESCE_MS = 10 * 60_000;

/** Scenarios that describe work; personal timers, sounds and counters stay out. */
export const ZAICODE_HOME_JOURNAL_SCENARIOS: ReadonlySet<string> = new Set([
  "agent.done",
  "agent.failed",
  "agent.question",
  "agent.human",
  "limits.refill",
  "limits.low",
  "autostart.fire",
  "autostart.missed",
  "router.free",
  "router.ready",
  "saimail.new",
]);

const STORAGE_KEY = "zaicode-home-journal-v1";
const KEEP = 80;

function load(): ZaicodeHomeJournalEvent[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (entry): entry is ZaicodeHomeJournalEvent =>
          Boolean(entry) &&
          typeof (entry as ZaicodeHomeJournalEvent).scenario === "string" &&
          typeof (entry as ZaicodeHomeJournalEvent).at === "number" &&
          typeof (entry as ZaicodeHomeJournalEvent).title === "string",
      )
      .map((entry) => ({ ...entry, body: typeof entry.body === "string" ? entry.body : "" }))
      .slice(-KEEP);
  } catch {
    return [];
  }
}

export const useZaicodeHomeJournal = create<{ events: ZaicodeHomeJournalEvent[] }>(() => ({
  events: typeof localStorage === "undefined" ? [] : load(),
}));

/** Adds one event (ignored for scenarios outside the journal). */
export function recordZaicodeHomeEvent(scenario: string, title: string, body: string, at: number = Date.now()): void {
  if (!ZAICODE_HOME_JOURNAL_SCENARIOS.has(scenario)) return;
  const current = useZaicodeHomeJournal.getState().events;
  const last = current[current.length - 1];
  const collapsed = last &&
    last.scenario === scenario &&
    last.title === title.slice(0, 160) &&
    last.body === body.slice(0, 240) &&
    at - last.at >= 0 &&
    at - last.at <= ZAICODE_HOME_JOURNAL_COALESCE_MS
    // T-709: one entry with a count, not N identical cards. The original `at`
    // is kept so the timeline says when the storm started, not when it last
    // repeated.
    ? [...current.slice(0, -1), { ...last, count: (last.count ?? 1) + 1 }]
    : [...current, { scenario, at, title: title.slice(0, 160), body: body.slice(0, 240) }];
  const events = collapsed.slice(-KEEP);
  useZaicodeHomeJournal.setState({ events });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(events));
  } catch {
    // this session only
  }
}

export function clearZaicodeHomeJournal(): void {
  useZaicodeHomeJournal.setState({ events: [] });
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // nothing stored
  }
}
