import { mergeZaicodeHostGoalBudgetRecord } from "@zcode/shared";
import type { ZaicodeGoalOutcome } from "./zaicodeGoalSupervisor.js";
import {
  resetZaicodeHostGoalBudgetForTest,
  writeZaicodeHostGoalBudget,
  zaicodeHostGoalBudgetAvailable,
  zaicodeHostGoalBudgetMirror,
} from "./zaicodeHostGoalBudget.js";

/**
 * T-282 (SAIHANDOFF F-02) / T-242 (SRC-160 R002): the durable half of goal supervision.
 *
 * The intent table is process-local on purpose -- a reload must not resurrect an
 * intent or its turn-end evidence. Two facts are different, and both live here:
 * the SPENT continuation budget (the operator's protection against a goal being
 * continued for ever) and the HAND-BACK state record (the breaker that keeps a goal
 * already handed back from being dispatched again). Same home, same shape, same
 * cap, and outside the supervisor so that file keeps its frozen line budget.
 *
 * ponytail: localStorage + JSON, capped with the intent table. Upgrade path when a
 * second process has to share either record: move it beside the session state on
 * the host.
 */

/** Both records keep at most this many entries, mirroring the intent table's cap. */
const MAX_LEDGER_ENTRIES = 200;

/**
 * T-242 (SRC-160 R002): the SPENT continuations are the one fact that has to
 * survive a renderer reload.
 *
 * The intent table is process-local: restoration derives open objectives from
 * authoritative briefs and never restores the previous process's turn-end evidence.
 * The BUDGET is different. It is the operator's protection against a goal being
 * continued for ever, and it used to live only in the table -- so a reload of
 * the same window handed the same objective a brand-new 20, and the goal could
 * be continued again indefinitely, one reload at a time.
 *
 * The ledger below is that budget's durable home: deterministic intent id ->
 * continuations already spent. It is deliberately NOT in the release-snapshot
 * allowlist (zaicodeSettingsSnapshot): this is runtime bookkeeping, not an
 * operator preference, so a profile restore legitimately starts from a fresh
 * budget.
 *
 * ponytail: localStorage + JSON, capped with the intent table. Upgrade path when
 * a second process has to share the budget: move it beside the session state on
 * the host.
 */
const GOAL_BUDGET_STORAGE_KEY = "zaicode-goal-budget-v1";
const GOAL_BUDGET_META_STORAGE_KEY = "zaicode-goal-budget-meta-v1";

function goalBudgetStore(): Storage | null {
  // Storage can be disabled by policy: a read or a write that throws must never
  // decide a continuation.
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export interface ZaicodeGoalBudgetRecord {
  continuations: number;
  startedAtMs: number;
  activeExecutionMs: number;
  providerWaitMs: number;
  tokensUsed: number;
  noProgressCount: number;
}

type GoalBudgetMeta = Omit<ZaicodeGoalBudgetRecord, "continuations">;

function readGoalContinuationCounts(): Record<string, number> {
  const store = goalBudgetStore();
  if (!store) return {};
  try {
    const raw = store.getItem(GOAL_BUDGET_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const counts: Record<string, number> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        counts[id] = value;
      }
    }
    return counts;
  } catch {
    return {};
  }
}

function readGoalBudgetMetaMap(): Record<string, GoalBudgetMeta> {
  const store = goalBudgetStore();
  if (!store) return {};
  try {
    const raw = store.getItem(GOAL_BUDGET_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const meta: Record<string, GoalBudgetMeta> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const rec = value as Partial<GoalBudgetMeta>;
      const startedAtMs = typeof rec.startedAtMs === "number" && Number.isFinite(rec.startedAtMs) && rec.startedAtMs > 0 ? rec.startedAtMs : 0;
      if (startedAtMs <= 0) continue;
      meta[id] = {
        startedAtMs,
        activeExecutionMs: typeof rec.activeExecutionMs === "number" && Number.isFinite(rec.activeExecutionMs) ? Math.max(0, rec.activeExecutionMs) : 0,
        providerWaitMs: typeof rec.providerWaitMs === "number" && Number.isFinite(rec.providerWaitMs) ? Math.max(0, rec.providerWaitMs) : 0,
        tokensUsed: typeof rec.tokensUsed === "number" && Number.isFinite(rec.tokensUsed) ? Math.max(0, rec.tokensUsed) : 0,
        noProgressCount: typeof rec.noProgressCount === "number" && Number.isFinite(rec.noProgressCount) ? Math.max(0, rec.noProgressCount) : 0,
      };
    }
    return meta;
  } catch {
    return {};
  }
}

function writeCappedJson(store: Storage, key: string, map: Record<string, unknown>): void {
  const ids = Object.keys(map);
  for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_LEDGER_ENTRIES))) delete map[stale];
  store.setItem(key, JSON.stringify(map));
}

/** The renderer's own cached copy (the pre-T-661 durable home). */
function readLocalZaicodeGoalBudgetRecord(intentId: string): ZaicodeGoalBudgetRecord | null {
  const continuations = readGoalContinuationCounts()[intentId] ?? 0;
  const meta = readGoalBudgetMetaMap()[intentId];
  if (continuations <= 0 && !meta) return null;
  return {
    continuations,
    startedAtMs: meta?.startedAtMs ?? 0,
    activeExecutionMs: meta?.activeExecutionMs ?? 0,
    providerWaitMs: meta?.providerWaitMs ?? 0,
    tokensUsed: meta?.tokensUsed ?? 0,
    noProgressCount: meta?.noProgressCount ?? 0,
  };
}

/**
 * Budget accounting for this intent (null when never recorded).
 *
 * T-661 §12: the Host is the owner. When it is present the answer is the
 * conservative merge of its durable record and this renderer's cache -- the
 * more spent campaign with the earlier start -- so a stale cache can never hand
 * the same objective a larger envelope than the Host already charged.
 */
export function readZaicodeGoalBudgetRecord(intentId: string): ZaicodeGoalBudgetRecord | null {
  const local = readLocalZaicodeGoalBudgetRecord(intentId);
  if (!zaicodeHostGoalBudgetAvailable()) return local;
  const durable = zaicodeHostGoalBudgetMirror(intentId);
  if (!durable) return local;
  const merged = mergeZaicodeHostGoalBudgetRecord(
    {
      intentId,
      continuations: local?.continuations ?? 0,
      startedAtMs: local?.startedAtMs ?? 0,
      activeExecutionMs: local?.activeExecutionMs ?? 0,
      providerWaitMs: local?.providerWaitMs ?? 0,
      tokensUsed: local?.tokensUsed ?? 0,
      noProgressCount: local?.noProgressCount ?? 0,
      updatedAt: 0,
    },
    durable,
  );
  if (merged.continuations <= 0 && merged.startedAtMs <= 0) return null;
  return {
    continuations: merged.continuations,
    startedAtMs: merged.startedAtMs,
    activeExecutionMs: merged.activeExecutionMs,
    providerWaitMs: merged.providerWaitMs,
    tokensUsed: merged.tokensUsed,
    noProgressCount: merged.noProgressCount,
  };
}

/** Persist durable budget accounting (startedAtMs + continuations + active/wait ms). */
export function writeZaicodeGoalBudgetRecord(
  intentId: string,
  record: ZaicodeGoalBudgetRecord | null,
): void {
  if (!intentId) return;
  // T-661 §12: the Host commit is the durable half; it is issued for every
  // intent write, ahead of any local-store availability, so a disabled
  // localStorage costs the renderer cache and not the campaign accounting.
  // A zeroed count or a clear is a deliberate reset (a fresh submission, or the
  // draft intent being re-keyed onto its bound session).
  void writeZaicodeHostGoalBudget(
    intentId,
    record ? { ...record, intentId, updatedAt: Date.now() } : null,
    { allowReset: record === null || record.continuations === 0 },
  );
  const store = goalBudgetStore();
  if (!store) return;
  try {
    const counts = readGoalContinuationCounts();
    const meta = readGoalBudgetMetaMap();
    if (record && record.continuations > 0) counts[intentId] = record.continuations;
    else delete counts[intentId];
    if (record && record.startedAtMs > 0) {
      meta[intentId] = {
        startedAtMs: record.startedAtMs,
        activeExecutionMs: record.activeExecutionMs,
        providerWaitMs: record.providerWaitMs,
        tokensUsed: record.tokensUsed,
        noProgressCount: record.noProgressCount,
      };
    } else {
      delete meta[intentId];
    }
    writeCappedJson(store, GOAL_BUDGET_STORAGE_KEY, counts);
    writeCappedJson(store, GOAL_BUDGET_META_STORAGE_KEY, meta);
  } catch {
    // A full or disabled store costs durability, never the continuation in hand.
  }
}

/** Spent continuations recorded on disk for this intent (0 when nothing is known). */
export function spentZaicodeGoalContinuations(intentId: string): number {
  return readGoalContinuationCounts()[intentId] ?? 0;
}

/** Persist one intent's spent budget; 0 clears the entry. */
export function writeZaicodeGoalContinuationLedger(intentId: string, spent: number): void {
  if (spent <= 0) {
    writeZaicodeGoalBudgetRecord(intentId, null);
    return;
  }
  const existing = readZaicodeGoalBudgetRecord(intentId);
  writeZaicodeGoalBudgetRecord(intentId, {
    continuations: spent,
    startedAtMs: existing?.startedAtMs && existing.startedAtMs > 0 ? existing.startedAtMs : Date.now(),
    activeExecutionMs: existing?.activeExecutionMs ?? 0,
    providerWaitMs: existing?.providerWaitMs ?? 0,
    tokensUsed: existing?.tokensUsed ?? 0,
    noProgressCount: existing?.noProgressCount ?? 0,
  });
}

/**
 * T-282 (SAIHANDOFF F-02): the blocker handback.
 *
 * The audit watched the host dispatch sixteen automatic `cc` inputs after SAIPEN
 * had already answered a goal-blocked RESTATE_AND_STOP, and the intent table
 * cannot remember that across a reload: a restored goal is handed an opportunity
 * from a brief that has not caught up with the park yet.
 *
 * What may be dispatched is therefore gated on the state a handback was delivered
 * at. While the authority publishes the same objective at the same revision --
 * whatever the goal row says in the meantime -- the wall stands and nothing goes
 * out. Reactivation is a QUALIFYING CHANGE, never time: a new revision, a
 * different objective, a fresh instruction or the operator's stop, each of which
 * changes or clears the record.
 *
 * ponytail: same durable home as the budget (localStorage + JSON, capped with the
 * intent table). Move it beside the session state on the host when a second
 * process has to share it.
 */
const GOAL_HANDBACK_STORAGE_KEY = "zaicode-goal-handback-v1";

export interface ZaicodeGoalHandback {
  /** The disposition the handback delivered: a parked goal, or a finished one. */
  kind: "blocked" | "complete";
  /** The objective the wall was hit on. A different objective is different work. */
  objective: string;
  /** The authority's state revision at delivery (`brief.updatedAt` as text). */
  revision: string;
}

function readGoalHandbackLedger(): Record<string, ZaicodeGoalHandback> {
  const store = goalBudgetStore();
  if (!store) return {};
  try {
    const raw = store.getItem(GOAL_HANDBACK_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const ledger: Record<string, ZaicodeGoalHandback> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const row = value as Partial<ZaicodeGoalHandback> | null;
      if (!row || (row.kind !== "blocked" && row.kind !== "complete")) continue;
      // A revision is text over the wire, but a legacy writer may have stored a
      // number: coerce rather than drop, or the wall would silently disappear.
      if (typeof row.objective !== "string") continue;
      if (typeof row.revision !== "string" && typeof row.revision !== "number") continue;
      ledger[id] = { kind: row.kind, objective: row.objective, revision: String(row.revision) };
    }
    return ledger;
  } catch {
    return {};
  }
}

function writeGoalHandbackLedger(intentId: string, record: ZaicodeGoalHandback | null): void {
  const store = goalBudgetStore();
  if (!store || !intentId) return;
  try {
    const ledger = readGoalHandbackLedger();
    if (record) ledger[intentId] = record;
    else delete ledger[intentId];
    const ids = Object.keys(ledger);
    for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_LEDGER_ENTRIES))) delete ledger[stale];
    store.setItem(GOAL_HANDBACK_STORAGE_KEY, JSON.stringify(ledger));
  } catch {
    // A disabled or full store costs the memory of one handback, never a send.
  }
}

/** The handback this intent last delivered, or null when it never handed one back. */
export function zaicodeGoalHandback(intentId: string): ZaicodeGoalHandback | null {
  return readGoalHandbackLedger()[intentId] ?? null;
}

/** Remember the exact state a blocker or finished handback was delivered at. */
export function noteZaicodeGoalHandback(intentId: string, record: ZaicodeGoalHandback): void {
  writeGoalHandbackLedger(intentId, record);
}

/** A qualifying change re-arms: the wall is forgotten. */
export function clearZaicodeGoalHandback(intentId: string): void {
  writeGoalHandbackLedger(intentId, null);
}

/**
 * T-557: what a handback wall is keyed to.
 *
 * The record's `revision` used to be `brief.updatedAt`, the tasks-index activity
 * stamp. That stamp moves on every task-list publish -- including the end of the
 * automatic turn the wall is supposed to stop -- so the wall was gone before the
 * next render and a goal parked on an operator-blocked SAIPEN answer re-armed on
 * every pass (ten adjacent runs in sixteen minutes, each printing the same
 * BLOCKED handback).
 *
 * The identity is the goal's own published disposition instead: the same objective
 * in the same status is the same wall, whatever else the row did. What lifts it is
 * a real authority change or a human one -- a different objective, the goal being
 * resumed (status back to active) or re-parked as something else, a fresh
 * submission or the operator's stop (both of which clear the record).
 */
export function zaicodeGoalHandbackRevision(
  goalStatus: "active" | "paused" | "budget_limited" | "complete" | null | undefined,
): string {
  return goalStatus ?? "unknown";
}

/**
 * Does the delivered handback still stand? Yes while the authority publishes the
 * same objective at the same revision: a reload, a re-render or a brief that has
 * not caught up with the park yet must not re-arm a goal the authority already
 * answered. A new revision, a different objective or a cleared record means the
 * wall is gone.
 */
export function zaicodeGoalHandbackStands(
  intentId: string,
  state: { objective: string; revision: string | number | null | undefined },
): boolean {
  const record = zaicodeGoalHandback(intentId);
  if (!record) return false;
  if (record.objective !== state.objective) return false;
  const revision = state.revision === null || state.revision === undefined ? "" : String(state.revision);
  // T-557: an equal disposition is the same wall, whatever tasks-index activity says.
  // A DIFFERENT disposition is a qualifying change -- a resume (paused -> active) is a
  // human action and must re-arm, and a fresh submission or the operator's stop clears
  // the record outright. What must never re-arm is the same disposition seen again
  // after the automatic turn bumped the activity stamp; that stamp is no longer part
  // of this identity at all.
  return record.revision === revision;
}

/**
 * What a state hands back, if anything: `complete` for a finished goal, `blocked`
 * for the authority's parked or budget-limited goal, or for an intent whose own
 * fold says blocked. An unknown status is NOT a handback: "nothing proved it
 * blocked" must never freeze a working goal.
 */
export function zaicodeGoalHandbackKind(input: {
  goalStatus: "active" | "paused" | "budget_limited" | "complete" | null;
  outcome?: ZaicodeGoalOutcome;
}): "blocked" | "complete" | null {
  if (input.goalStatus === "complete") return "complete";
  if (input.goalStatus === "paused" || input.goalStatus === "budget_limited") return "blocked";
  if (input.outcome === "blocked") return "blocked";
  return null;
}

/** The whole handback ledger goes: the test seam, and nothing else. */
export function clearZaicodeGoalHandbacks(): void {
  const store = goalBudgetStore();
  if (!store) return;
  try {
    store.removeItem(GOAL_HANDBACK_STORAGE_KEY);
  } catch {
    // A disabled store has nothing to clear.
  }
}

/** Test seam: both records are durable, so a test must be able to forget them. */
export function resetZaicodeGoalLedgersForTest(): void {
  resetZaicodeHostGoalBudgetForTest();
  const store = goalBudgetStore();
  if (!store) return;
  try {
    store.removeItem(GOAL_BUDGET_STORAGE_KEY);
    store.removeItem(GOAL_BUDGET_META_STORAGE_KEY);
  } catch {
    // storage may be disabled
  }
  clearZaicodeGoalHandbacks();
}
