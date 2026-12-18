import { createHash } from "node:crypto";
import {
  classifyProviderFailure,
  isProviderQuotaExhaustionClass,
  ZAICODE_JOB_RECOVERY_DELEGATED_KEPT,
  ZAICODE_JOB_RECOVERY_FAILURES_KEPT,
  type ZaicodeJob,
  type ZaicodeJobRecovery,
  type ZaicodeJobRecoveryStrategy,
} from "@zcode/shared";

export const ZAICODE_JOB_RECOVERABLE_PREFIX = "recoverable: ";
/** A parked job: every recovery strategy was spent without verified progress. */
export const ZAICODE_JOB_NO_PROGRESS_PREFIX = "no_progress: ";
/** Failed runs in a row without verified progress after which the job is parked. */
export const ZAICODE_JOB_RECOVERY_PARK_STALL = 4;

function providerStop(error: string) {
  // 终态事件只带文本，仅读取明确的 HTTP 状态，不能把任意数字当作限流。
  const code = error.match(/(?:^|\bHTTP(?:\/\d(?:\.\d)?)?\s+)(402|429|500|502|503|504|529)\b/i)?.[1];
  return classifyProviderFailure({ message: error, statusCode: code ? Number(code) : undefined });
}

export function isZaicodeQueueOwnedJob(job: Pick<ZaicodeJob, "auditMetadata">): boolean {
  return !job.auditMetadata;
}

/**
 * P0 worker recovery: a recovered run that claimed success while the project's trusted gates
 * fail. It is the run's own failure (it climbs the crash ladder), never a completion.
 */
export const ZAICODE_UNVERIFIED_COMPLETION_PREFIX = "unverified_completion: ";

const WORKER_STOP = /^(?:worker[_ ](?:crashed|exited)\b|unverified_completion:)/i;

export function isZaicodeRecoverableRunError(error: string | undefined): boolean {
  if (!error) return false;
  if (/^route_unavailable:/i.test(error) || WORKER_STOP.test(error)) return true;
  const classification = providerStop(error);
  return (
    isProviderQuotaExhaustionClass(classification) ||
    classification === "TEMPORARY_RATE_LIMIT" ||
    classification === "CONCURRENCY_LIMIT" ||
    classification === "PROVIDER_OVERLOADED" ||
    classification === "PROVIDER_UNAVAILABLE" ||
    classification === "NETWORK_FAILURE"
  );
}

/**
 * How a queue run stopped. `shutdown`: the app was closed (not the job's failure). `interrupted`:
 * the app died under the run. `crash`: the worker died. `external`: the provider or the route
 * failed, which waiting and the route fallback answer, not a new approach.
 */
export type ZaicodeRunStopKind = "shutdown" | "interrupted" | "crash" | "external";

export function zaicodeRunStopKind(error: string | undefined): ZaicodeRunStopKind | null {
  if (error === "interrupted_by_shutdown") return "shutdown";
  if (error === "interrupted_by_restart") return "interrupted";
  if (!error?.startsWith(ZAICODE_JOB_RECOVERABLE_PREFIX)) return null;
  return WORKER_STOP.test(error.slice(ZAICODE_JOB_RECOVERABLE_PREFIX.length)) ? "crash" : "external";
}

/** The failure without what changes from one occurrence to the next: equal signatures are one failure. */
export function zaicodeFailureSignature(error: string): string {
  return error
    .replace(/^recoverable: /, "")
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "#")
    .replace(/\d{4}-\d{2}-\d{2}[t ][\d:.]+z?/g, "#")
    .replace(/\b(?:0x)?[0-9a-f]{8,}\b/g, "#")
    .replace(/\d{4,}/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** What the host verified itself about one stopped run. Nothing here comes from the worker. */
export interface ZaicodeRunEvidence {
  /** Trusted gates (`.zcode/audit-gates.json`) run by the host after the stop; null: none usable. */
  gates: Record<string, boolean> | null;
  /** Signatures (`zaicodeDelegatedTaskSignature`) of the job's children that completed during the run. */
  completedChildren: string[];
}

/** What a delegated task asks for, as one stable signature: the same task twice is one task. */
export function zaicodeDelegatedTaskSignature(task: { title: string; instructions: string }): string {
  const text = `${task.title}\n${task.instructions}`.toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

const EMPTY_LEDGER: ZaicodeJobRecovery = { stall: 0, external: 0, strategy: "resume", failures: [] };

/** The strategy a number of failed runs without progress calls for. */
export function zaicodeRecoveryStrategyFor(stall: number): ZaicodeJobRecoveryStrategy {
  return stall <= 1 ? "resume" : stall === 2 ? "evidence" : "fresh";
}

/**
 * Gates show progress only when they beat their best: every gate that ever passed still passes
 * and one that never passed passes now. The first measurement is the baseline; a gate added or
 * rewritten later (a new id or command) never counts, and a gate that disappears is a
 * regression. Breaking a test and fixing it again, or fixing one test and breaking another by
 * turns, shows none, so the gates of one job can prove progress only finitely often.
 */
function gateProgress(
  best: Record<string, boolean> | undefined,
  now: Record<string, boolean>,
): { improved: string[]; best: Record<string, boolean> } {
  if (!best) return { improved: [], best: { ...now } };
  if (Object.entries(best).some(([key, passed]) => passed && now[key] !== true)) return { improved: [], best };
  const improved = Object.keys(best).filter((key) => !best[key] && now[key] === true);
  return { improved, best: Object.fromEntries(Object.keys(best).map((key) => [key, best[key] || now[key] === true])) };
}

/** A gate key without its command digest, for the people and workers who read the evidence. */
function gateName(key: string): string {
  return key.replace(/#[0-9a-f]{12}$/, "");
}

/** Whether a stopped run still has to be absorbed into its job's ledger. */
export function needsZaicodeRecoveryAbsorb(job: ZaicodeJob): boolean {
  return !!job.runId && job.recovery?.runId !== job.runId && zaicodeRunStopKind(job.error) !== null;
}

/**
 * Absorb one stopped run into the job's recovery ledger (pure). Verified progress restarts the
 * strategy ladder; a run without it climbs the ladder whatever its length, because run time
 * proves nothing. An app shutdown is nobody's failure and leaves the ladder where it was.
 */
export function absorbZaicodeRun(job: ZaicodeJob, evidence: ZaicodeRunEvidence, now: number): ZaicodeJobRecovery {
  const prior = job.recovery ?? EMPTY_LEDGER;
  const kind = zaicodeRunStopKind(job.error);
  if (!job.runId || !job.error || !kind || prior.runId === job.runId) return prior;
  const next: ZaicodeJobRecovery = { ...prior, runId: job.runId };
  delete next.parked;
  if (kind === "shutdown") return next;
  const proof: string[] = [];
  const counted = new Set(prior.delegated ?? []);
  const fresh = [...new Set(evidence.completedChildren)].filter((signature) => !counted.has(signature));
  if (fresh.length > 0) {
    proof.push(`${fresh.length} new delegated task(s) completed`);
    next.delegated = [...(prior.delegated ?? []), ...fresh].slice(-ZAICODE_JOB_RECOVERY_DELEGATED_KEPT);
  }
  if (evidence.gates) {
    const gates = gateProgress(prior.gates, evidence.gates);
    if (gates.improved.length > 0) proof.push(`trusted gates now pass: ${gates.improved.map(gateName).join(", ")}`);
    next.gates = gates.best;
  }
  if (proof.length > 0) {
    next.progress = { at: now, runId: job.runId, evidence: proof };
    next.stall = 0;
    next.external = 0;
  }
  if (kind === "external") next.external += 1;
  else next.stall += 1;
  const error = job.error.startsWith(ZAICODE_JOB_RECOVERABLE_PREFIX)
    ? job.error.slice(ZAICODE_JOB_RECOVERABLE_PREFIX.length)
    : job.error;
  next.failures = [
    ...prior.failures,
    {
      runId: job.runId,
      attempt: job.attempt,
      at: now,
      kind,
      signature: zaicodeFailureSignature(error),
      error: error.length > 300 ? `${error.slice(0, 299)}…` : error,
      strategy: prior.strategy,
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
    },
  ].slice(-ZAICODE_JOB_RECOVERY_FAILURES_KEPT);
  next.strategy = zaicodeRecoveryStrategyFor(next.stall);
  return next;
}

/** Every strategy was spent: the run absorbed last left the job without progress once more. */
export function isZaicodeRecoverySpent(recovery: ZaicodeJobRecovery | undefined): boolean {
  return (recovery?.stall ?? 0) >= ZAICODE_JOB_RECOVERY_PARK_STALL;
}

/** The operator-visible reason a job waits after its strategies were spent. */
export function describeZaicodeRecoverySpent(recovery: ZaicodeJobRecovery): string {
  const last = recovery.failures.at(-1);
  const same = last ? recovery.failures.filter((failure) => failure.signature === last.signature).length : 0;
  return (
    ZAICODE_JOB_NO_PROGRESS_PREFIX +
    `${recovery.stall} runs in a row stopped without verified progress` +
    (last ? ` (last: ${last.error}; the same failure ${same} time(s))` : "") +
    ". Tried: continuing, continuing with the failure evidence, a fresh worker that diagnosed it " +
    "independently. It waits for a change in the project (a new commit) or for Resume."
  );
}

// 只限制退避时间，不能用累计尝试次数永久停掉原任务。
function backoff(base: number, step: number): number {
  return base * 2 ** Math.min(3, Math.max(0, step));
}

/**
 * When a stopped, absorbed run may go back to the queue. A shutdown resumes at once; so does the
 * first death of the app under a run. Crashes and app deaths without progress wait longer as
 * the ladder climbs; external stops wait by their own streak (longer for quota). Delays never
 * grow past 8x their base and there is no lifetime cap; a spent ladder parks the job instead.
 */
export function isZaicodeJobAutoRecoverable(job: ZaicodeJob, now: number): boolean {
  if (job.status !== "blocked" || !isZaicodeQueueOwnedJob(job)) return false;
  const kind = zaicodeRunStopKind(job.error);
  if (!kind || needsZaicodeRecoveryAbsorb(job) || isZaicodeRecoverySpent(job.recovery)) return false;
  const ledger = job.recovery ?? EMPTY_LEDGER;
  const waited = now - job.updatedAt;
  if (kind === "shutdown") return true;
  if (kind === "interrupted") return ledger.stall <= 1 || waited >= backoff(30_000, ledger.stall - 2);
  if (kind === "crash") return waited >= backoff(30_000, ledger.stall - 1);
  const error = job.error!.slice(ZAICODE_JOB_RECOVERABLE_PREFIX.length);
  const base = isProviderQuotaExhaustionClass(providerStop(error)) ? 300_000 : 30_000;
  return waited >= backoff(base, ledger.external - 1);
}

/** The operator's Resume is a new opportunity: the ladder restarts, the failure history stays. */
export function resetZaicodeRecoveryForResume(recovery: ZaicodeJobRecovery): ZaicodeJobRecovery {
  const { parked: _parked, ...rest } = recovery;
  return { ...rest, stall: 0, external: 0, strategy: "resume" };
}
