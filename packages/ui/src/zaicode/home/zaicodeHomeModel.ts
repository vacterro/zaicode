import {
  effectiveZaicodeWindows,
  isZaicodeRouterErrorRecent,
  zaicodeNextRefillAt,
  zaicodeWindowShowsLiveCountdown,
  type ZaicodeEngineAccount,
  type ZaicodeJob,
  type ZaicodeLimitSnapshot,
  type ZaicodeProjectRuntimeState,
  type ZaicodeRouterCombo,
  type ZaicodeRouterConnection,
  type ZaicodeStatsSourceState,
} from "@zcode/shared";
import { isZaicodeEngineShown, orderZaicodeAccounts, type ZaicodeMeterPrefs } from "../zaicodeMeterPrefs.js";
import type { ZaicodeRouterHostInfo } from "../zaicodeRouterSetup.js";
import type { ZaicodeRouterStatus } from "../zaicodeRouter.js";

/**
 * SAIHOME read model (T-56): pure functions from the owners' state to what
 * each module shows. Every value carries where it came from and how fresh it
 * is; "not known" stays null and is never shown as 0.
 */

export type ZaicodeHomeTruth = "authoritative" | "derived" | "estimated" | "stale" | "unavailable";

// ---------------------------------------------------------------------------
// Limits wall
// ---------------------------------------------------------------------------

/** A quota reading older than this is shown as stale. */
export const ZAICODE_HOME_QUOTA_STALE_MS = 30 * 60_000;

export interface ZaicodeHomeLimitRow {
  account: ZaicodeEngineAccount;
  snapshot: ZaicodeLimitSnapshot | undefined;
  truth: ZaicodeHomeTruth;
  /** i18n id ("zaicode.home.limit.*") or null; callers format it. */
  needsAttentionId: string | null;
  nextResetAt: number | null;
}

/**
 * Engines in the wall: the operator's hidden accounts never; the meter's
 * filters apply unless `showAll` (a temporary view that does not touch the
 * saved filters). Accounts that need sign-in always stay visible.
 */
export function zaicodeHomeLimitRows(input: {
  accounts: readonly ZaicodeEngineAccount[];
  hiddenAccounts: readonly string[];
  limits: Record<string, ZaicodeLimitSnapshot>;
  meterPrefs: Pick<ZaicodeMeterPrefs, "hideZeroUsage" | "onlyUsable5h" | "filterMeter" | "filterTiles" | "meterHidden" | "accountOrder">;
  showAll: boolean;
  now: number;
}): { rows: ZaicodeHomeLimitRow[]; filtered: number } {
  const rows: ZaicodeHomeLimitRow[] = [];
  let filtered = 0;
  // Operator order is presentation only: every rule below still decides per account.
  for (const account of orderZaicodeAccounts(input.accounts, input.meterPrefs.accountOrder ?? [])) {
    if (input.hiddenAccounts.includes(account.id)) continue;
    const snapshot = input.limits[account.id];
    // T-134: a login never set up on this machine is an offer, not a problem (no "needs you", no red HEALTH).
    const needsAttentionId = account.optional
      ? null
      : account.status === "login-required"
        ? "zaicode.home.limit.signInRequired"
        : account.status === "cli-missing"
          ? "zaicode.home.limit.cliMissing"
          : null;
    if (!input.showAll && !needsAttentionId && !isZaicodeEngineShown(account, snapshot, input.meterPrefs, "meter", input.now)) {
      filtered += 1;
      continue;
    }
    const truth: ZaicodeHomeTruth =
      !snapshot || snapshot.fetchedAt === null
        ? "unavailable"
        : snapshot.error || input.now - snapshot.fetchedAt > ZAICODE_HOME_QUOTA_STALE_MS
          ? "stale"
          : "authoritative";
    rows.push({ account, snapshot, truth, needsAttentionId, nextResetAt: zaicodeNextResetOf(snapshot, input.now) });
  }
  return { rows, filtered };
}

/** Nearest future reset of a window that is not full. */
export function zaicodeNextResetOf(snapshot: ZaicodeLimitSnapshot | undefined, now: number): number | null {
  if (!snapshot) return null;
  let best: number | null = null;
  for (const window of effectiveZaicodeWindows(snapshot.windows, now)) {
    // Idle (starts on first use) and gated windows have no coming refill (SRC-048).
    // SRC-116: same 100% trap as the topbar clock -- a rolling window must reach SAIHOME.
    if (window.resetsAt === null) continue;
    if (!zaicodeWindowShowsLiveCountdown(window, now)) continue;
    if (best === null || window.resetsAt < best) best = window.resetsAt;
  }
  return best ?? zaicodeNextRefillAt(snapshot, now) ?? null;
}

// ---------------------------------------------------------------------------
// Queue / agents
// ---------------------------------------------------------------------------

export interface ZaicodeHomeQueueCounts {
  running: number;
  ready: number;
  waiting: number;
  blocked: number;
  /** Finished today (local midnight) as the queue rows say. */
  doneToday: number;
  failedToday: number;
}

const READY = new Set(["queued", "ready"]);

export function zaicodeHomeQueueCounts(jobs: readonly ZaicodeJob[] | null, startOfToday: number): ZaicodeHomeQueueCounts | null {
  if (!jobs) return null;
  const counts: ZaicodeHomeQueueCounts = { running: 0, ready: 0, waiting: 0, blocked: 0, doneToday: 0, failedToday: 0 };
  for (const job of jobs) {
    if (job.status === "running") counts.running += 1;
    else if (READY.has(job.status)) counts.ready += 1;
    else if (job.status === "waiting" || job.status === "draft") counts.waiting += 1;
    else if (job.status === "blocked") counts.blocked += 1;
    else if (job.finishedAt !== undefined && job.finishedAt >= startOfToday) {
      if (job.status === "completed") counts.doneToday += 1;
      else if (job.status === "failed") counts.failedToday += 1;
    }
  }
  return counts;
}

export function zaicodeStartOfToday(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export interface ZaicodeHomeRouting {
  state: "healthy" | "degraded" | "down" | "unavailable" | "checking";
  headlineId: string;
  headlineValues?: Record<string, string | number>;
  mode: string | null;
  pools: { name: string; models: number }[];
  providers: { total: number; active: number; failing: ZaicodeRouterConnection[] };
  restarts: number;
  lastError: string | null;
  lastScanAt: number | null;
  truth: ZaicodeHomeTruth;
}

/** Active connections whose last error is recent (T-133), the newest first. */
export function zaicodeRecentRouterFailures(
  connections: readonly ZaicodeRouterConnection[],
  now: number,
): ZaicodeRouterConnection[] {
  const at = (connection: ZaicodeRouterConnection) => {
    const time = connection.lastErrorAt ? Date.parse(connection.lastErrorAt) : Number.NaN;
    return Number.isNaN(time) ? 0 : time;
  };
  return connections
    .filter((connection) => connection.isActive && isZaicodeRouterErrorRecent(connection, now))
    .sort((left, right) => at(right) - at(left));
}

export function zaicodeHomeRouting(input: {
  status: ZaicodeRouterStatus;
  message: string;
  host: ZaicodeRouterHostInfo | null;
  combos: readonly ZaicodeRouterCombo[];
  connections: readonly ZaicodeRouterConnection[];
  lastScanAt: number | null;
  now?: number;
}): ZaicodeHomeRouting {
  const pools = input.combos
    .filter((combo) => /^(saifren|saiopp)$/i.test(combo.name))
    .map((combo) => ({ name: combo.name.toUpperCase(), models: combo.models.length }));
  const failing = zaicodeRecentRouterFailures(input.connections, input.now ?? Date.now());
  const active = input.connections.filter((connection) => connection.isActive).length;
  const base = {
    mode: input.host ? `${input.host.mode}${input.host.requestedMode === "auto" ? "zaicode.home.routing.modeAuto" : ""}` : null,
    pools,
    providers: { total: input.connections.length, active, failing },
    restarts: input.host?.restarts ?? 0,
    lastError: input.host?.lastError ?? null,
    lastScanAt: input.lastScanAt,
  };
  if (input.status === "unavailable") return { ...base, state: "unavailable", headlineId: "zaicode.home.routing.unavailable", truth: "unavailable" };
  if (input.status === "idle" || input.status === "loading") {
    return { ...base, state: "checking", headlineId: "zaicode.home.routing.checking", truth: "unavailable" };
  }
  if (input.status === "down") {
    return input.message
      ? { ...base, state: "down", headlineId: "zaicode.home.routing.downWithMessage", headlineValues: { message: input.message }, truth: "authoritative" }
      : { ...base, state: "down", headlineId: "zaicode.home.routing.down", truth: "authoritative" };
  }
  // SAIFREN (free) must have a model; SAIOPP (paid) is empty until a subscription is added, which is no fault.
  const free = pools.find((pool) => pool.name === "SAIFREN");
  const emptyFree = free !== undefined && free.models === 0;
  // A pool routes around a provider that erred: one or two out of dozens are no fault of the router. A real share is.
  const manyFailing = failing.length > 0 && failing.length >= Math.max(3, Math.ceil(active * 0.25));
  if (manyFailing || emptyFree || !free) {
    const whyId = emptyFree
      ? "zaicode.home.routing.degraded.saifrenNoModel"
      : !free
        ? "zaicode.home.routing.degraded.noSaifrenPool"
        : "zaicode.home.routing.degraded.providersFailed";
    return {
      ...base,
      state: "degraded",
      headlineId: "zaicode.home.routing.upWhy",
      headlineValues: { why: whyId, failing: failing.length, active },
      truth: "authoritative",
    };
  }
  if (failing.length > 0) {
    return {
      ...base,
      state: "healthy",
      headlineId: "zaicode.home.routing.healthyWithFailures",
      headlineValues: { failing: failing.length },
      truth: "authoritative",
    };
  }
  return { ...base, state: "healthy", headlineId: "zaicode.home.routing.healthy", truth: "authoritative" };
}

// ---------------------------------------------------------------------------
// Action Center: WHAT / WHY / IMPACT / ONE NEXT ACTION
// ---------------------------------------------------------------------------

export type ZaicodeHomeActionKind =
  | "open-router"
  | "troubleshoot-router"
  | "open-engines"
  | "read-engine"
  | "open-project"
  | "open-waiting"
  | "open-scheduler"
  | "open-home-settings";

export interface ZaicodeHomeActionItem {
  id: string;
  severity: "blocking" | "warning";
  whatId: string;
  whatValues?: Record<string, string | number>;
  /** Dynamic/host text when present; formatted copy otherwise via whyId. */
  whyId?: string;
  whyValues?: Record<string, string | number>;
  whyText?: string;
  impactId: string;
  impactValues?: Record<string, string | number>;
  action: { labelId: string; kind: ZaicodeHomeActionKind; target?: string };
}

export interface ZaicodeHomeProjectFact {
  path: string;
  name: string;
  state: ZaicodeProjectRuntimeState | null;
  reason: string | null;
  disabled: boolean;
}

export function zaicodeHomeActionItems(input: {
  routing: ZaicodeHomeRouting;
  limitRows: readonly ZaicodeHomeLimitRow[];
  projects: readonly ZaicodeHomeProjectFact[];
  waitingSessions: number;
  schedules: readonly { id: string; name: string; problem: string | null }[];
  statsSources: readonly ZaicodeStatsSourceState[];
  statsError: string | null;
  /** Events recorded so far (null = not read yet). */
  statsEventCount?: number | null;
}): ZaicodeHomeActionItem[] {
  const items: ZaicodeHomeActionItem[] = [];
  if (input.routing.state === "down") {
    items.push({
      id: "router-down",
      severity: "blocking",
      whatId: "zaicode.home.action.routerDown.what",
      ...(input.routing.lastError
        ? { whyText: input.routing.lastError }
        : { whyId: "zaicode.home.action.routerDown.whyFallback" }),
      impactId: "zaicode.home.action.routerDown.impact",
      action: { labelId: "zaicode.home.action.autotroubleshoot", kind: "troubleshoot-router" },
    });
  } else if (input.routing.state === "degraded") {
    const failingError = input.routing.providers.failing[0]?.lastError;
    items.push({
      id: "router-degraded",
      severity: "warning",
      whatId: input.routing.headlineId,
      whatValues: input.routing.headlineValues,
      ...(failingError ? { whyText: failingError } : { whyId: "zaicode.home.action.routerDegraded.whyFallback" }),
      impactId: "zaicode.home.action.routerDegraded.impact",
      action: { labelId: "zaicode.home.action.openRouter", kind: "open-router" },
    });
  }
  if (input.waitingSessions > 0) {
    items.push({
      id: "sessions-waiting",
      severity: "blocking",
      whatId: "zaicode.home.action.sessionsWaiting.what",
      whatValues: { count: input.waitingSessions },
      whyId: "zaicode.home.action.sessionsWaiting.why",
      impactId: "zaicode.home.action.sessionsWaiting.impact",
      action: { labelId: "zaicode.home.action.open", kind: "open-waiting" },
    });
  }
  for (const project of input.projects) {
    if (project.disabled || project.state !== "blocked") continue;
    items.push({
      id: `project-${project.path}`,
      severity: "blocking",
      whatId: "zaicode.home.action.projectBlocked.what",
      whatValues: { name: project.name },
      ...(project.reason ? { whyText: project.reason } : { whyId: "zaicode.home.action.projectBlocked.whyFallback" }),
      impactId: "zaicode.home.action.projectBlocked.impact",
      action: { labelId: "zaicode.home.action.openProject", kind: "open-project", target: project.path },
    });
  }
  for (const row of input.limitRows) {
    if (row.needsAttentionId) {
      const attentionId = row.needsAttentionId;
      items.push({
        id: `engine-${row.account.id}`,
        severity: "warning",
        whatId: attentionId,
        ...(row.account.statusDetail ? { whyText: row.account.statusDetail } : { whyId: attentionId }),
        impactId: "zaicode.home.action.engineAttention.impact",
        action: { labelId: "zaicode.home.action.enginesLimits", kind: "open-engines" },
      });
    } else if (row.truth === "stale" && row.snapshot?.error) {
      items.push({
        id: `engine-stale-${row.account.id}`,
        severity: "warning",
        whatId: "zaicode.home.action.engineStale.what",
        whatValues: { label: row.account.label },
        whyText: row.snapshot.error,
        impactId: "zaicode.home.action.engineStale.impact",
        action: { labelId: "zaicode.home.action.readAgain", kind: "read-engine", target: row.account.id },
      });
    }
  }
  for (const schedule of input.schedules) {
    if (!schedule.problem) continue;
    items.push({
      id: `schedule-${schedule.id}`,
      severity: "warning",
      whatId: "zaicode.home.action.schedule.what",
      whatValues: { name: schedule.name, problem: schedule.problem },
      whyText: schedule.problem,
      impactId: "zaicode.home.action.schedule.impact",
      action: { labelId: "zaicode.home.action.openScheduler", kind: "open-scheduler" },
    });
  }
  const agentDb = input.statsSources.find((source) => source.source === "agent-db" && source.state === "unavailable");
  // A new profile has no agent usage store until the agent's first run: nothing
  // is missing yet (like a pool without a subscription), so no red HEALTH on the
  // first launch. A store that goes missing after statistics exist is a fault.
  const notCreatedYet = input.statsEventCount === 0 && /usage store not found/.test(agentDb?.detail ?? "");
  const statsDown = input.statsError ?? (notCreatedYet ? undefined : agentDb?.detail);
  if (statsDown && !/not read yet/.test(statsDown)) {
    items.push({
      id: "stats-source",
      severity: "warning",
      whatId: "zaicode.home.action.statsSource.what",
      whyText: statsDown,
      impactId: "zaicode.home.action.statsSource.impact",
      action: { labelId: "zaicode.home.action.saihomeSettings", kind: "open-home-settings" },
    });
  }
  return items.sort((left, right) => (left.severity === right.severity ? 0 : left.severity === "blocking" ? -1 : 1));
}

/** "4.2 s", "3m 10s", "2h 05m", "3d 4h": short, exact enough, no rounding to zero. */
export function formatZaicodeRuntime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** "×1.8", "−40%" style comparison text; null ratio -> the not-enough-data bundle id. */
export function formatZaicodeRatio(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "zaicode.home.stats.notEnoughData";
  if (ratio >= 1) return `×${ratio.toFixed(ratio >= 10 ? 0 : 1)}`;
  return `−${Math.round((1 - ratio) * 100)}%`;
}

export function formatZaicodePercent(share: number | null): string {
  return share === null || !Number.isFinite(share) ? "zaicode.home.stats.notEnoughData" : `${Math.round(share * 100)}%`;
}

/** True when a format* result is the not-enough-data sentinel id, not a number. */
export function zaicodeHomeIsNotEnoughData(text: string): boolean {
  return text === "zaicode.home.stats.notEnoughData";
}
