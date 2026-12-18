import { z } from "zod";
import { modelSelectionSchema } from "./model-selection.js";

/**
 * ZAICODE 任务队列（handoff M7）契约与显式生命周期。
 *
 * 状态迁移是显式表而不是布尔位；终态不可逆出。运行状态的事实来源是队列存储，
 * UI 展示只是投影，不构成执行真相。任务行不复制会话状态机：sessionId 只做引用，
 * 会话生命周期仍归上游 session 运行时所有。
 */

export const ZAICODE_JOB_STATUSES = [
  "draft",
  "queued",
  "ready",
  "running",
  "waiting",
  "blocked",
  "completed",
  "failed",
  "cancelled",
] as const;

export type ZaicodeJobStatus = (typeof ZAICODE_JOB_STATUSES)[number];

export const zaicodeJobStatusSchema = z.enum(ZAICODE_JOB_STATUSES);

export const ZAICODE_JOB_TERMINAL_STATUSES = ["completed", "failed", "cancelled"] as const;

export type ZaicodeJobTerminalStatus = (typeof ZAICODE_JOB_TERMINAL_STATUSES)[number];

export function isZaicodeJobTerminal(status: ZaicodeJobStatus): boolean {
  return (ZAICODE_JOB_TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** 显式迁移表；未列出的迁移一律拒绝，不做隐式兜底。 */
const ZAICODE_JOB_TRANSITIONS: Record<ZaicodeJobStatus, readonly ZaicodeJobStatus[]> = {
  draft: ["queued", "cancelled"],
  queued: ["ready", "running", "blocked", "cancelled"],
  ready: ["queued", "running", "blocked", "cancelled"],
  running: ["waiting", "blocked", "completed", "failed", "cancelled"],
  waiting: ["running", "blocked", "failed", "cancelled"],
  blocked: ["queued", "ready", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export function canTransitionZaicodeJob(from: ZaicodeJobStatus, to: ZaicodeJobStatus): boolean {
  return ZAICODE_JOB_TRANSITIONS[from].includes(to);
}

export function assertZaicodeJobTransition(from: ZaicodeJobStatus, to: ZaicodeJobStatus): void {
  if (!canTransitionZaicodeJob(from, to)) {
    throw new Error(`ZAICODE job 非法状态迁移: ${from} -> ${to}`);
  }
}

/** 上游一轮输入的终态到队列状态的唯一映射；未知结果不能当作成功。 */
export function mapTaskOutcomeToZaicodeJobStatus(
  outcome: "succeeded" | "failed" | "stopped",
): ZaicodeJobTerminalStatus {
  if (outcome === "succeeded") return "completed";
  if (outcome === "stopped") return "cancelled";
  return "failed";
}

export const ZAICODE_JOB_DEFAULT_PRIORITY = 0;

/** 全局工作者并发上限：跨工作区总并发预算（Quick3 工厂支持多项目并行审计）。 */
export const ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT = 4;
export const ZAICODE_JOB_GLOBAL_CONCURRENCY_MAX = 16;

/**
 * Per-workspace user ceiling. Automatic dispatch also applies the live CPU/RAM/process-derived
 * capacity, so this value does not force the scheduler to keep this many workers running.
 */
export const ZAICODE_JOB_CONCURRENCY_DEFAULT = 1;
export const ZAICODE_JOB_CONCURRENCY_MAX = ZAICODE_JOB_GLOBAL_CONCURRENCY_MAX;
/** Reserved for the Director's private, durable A3 conversation in each workspace. */
export const DIRECTOR_AUDIT_SESSION_PREFIX = "director-a3-";
export function isDirectorAuditSession(sessionId: string): boolean {
  return sessionId.startsWith(DIRECTOR_AUDIT_SESSION_PREFIX);
}
/**
 * SAIHANDOFF-14 §6 (T-686): the audit lane's context lifecycle policy.
 * FRESH_CONTEXT_PER_REVIEW_ROUND is the default and, in this generation, the
 * only mode: at each recursive review round boundary (the round's first wave
 * dispatch) the Host fences the SAME private mirror conversation with the
 * product's own clearConversation branch cut, so a new round's inference never
 * runs on the accumulated transcript of earlier rounds. Durable evidence,
 * mission memory and the previous validated reports live outside the
 * conversation (campaign artifacts and the Director store), so the fence costs
 * no proof. Bounded context within one round's three waves is intentional
 * (§3): later waves of the SAME round may reference earlier ones.
 */
export const DIRECTOR_AUDIT_CONTEXT_LIFECYCLE = "FRESH_CONTEXT_PER_REVIEW_ROUND";
export const ZAICODE_GLOBAL_CONCURRENCY_SETTING_KEY = "max_global_worker_capacity";

/** 执行租约心跳：超过该时长无心跳的 running 行视为所属进程已死，启动时可回收。 */
export const ZAICODE_JOB_HEARTBEAT_STALE_MS = 2 * 60_000;

/** 编排探针的有界委托：只允许一跳，父任务完成后入队一个子任务。 */
export const zaicodeJobDelegationSchema = z
  .object({
    targetAgentId: z.string().trim().min(1),
    instructions: z.string().trim().min(1),
  })
  .strict();

export type ZaicodeJobDelegation = z.infer<typeof zaicodeJobDelegationSchema>;

export const zaicodeJobAuditMetadataSchema = z
  .object({
    campaignId: z.string().trim().min(1),
    batchId: z.string().trim().min(1).nullable().optional(),
    waveId: z.string().trim().min(1),
    attempt: z.number().int().nonnegative(),
    generation: z.number().int().nonnegative().optional(),
    directorMirror: z.literal(true).optional(),
  })
  .strict();

export type ZaicodeJobAuditMetadata = z.infer<typeof zaicodeJobAuditMetadataSchema>;

/**
 * T52: how the next recovery run of a queue job is made. `resume` goes on in the job's own
 * session; `evidence` goes on in it with the recorded failures and the order to change the
 * approach; `fresh` hands the task to a new worker (new session) that diagnoses independently.
 */
export const ZAICODE_JOB_RECOVERY_STRATEGIES = ["resume", "evidence", "fresh"] as const;
export const zaicodeJobRecoveryStrategySchema = z.enum(ZAICODE_JOB_RECOVERY_STRATEGIES);
export type ZaicodeJobRecoveryStrategy = z.infer<typeof zaicodeJobRecoveryStrategySchema>;

/** Recent stopped runs the ledger keeps, newest last. */
export const ZAICODE_JOB_RECOVERY_FAILURES_KEPT = 8;
export const ZAICODE_JOB_RECOVERY_DELEGATED_KEPT = 64;

export const zaicodeJobRecoveryFailureSchema = z
  .object({
    runId: z.string().trim().min(1),
    attempt: z.number().int().nonnegative(),
    at: z.number(),
    /** crash: the worker failed; interrupted: the app died under it; external: provider or route. */
    kind: z.enum(["crash", "interrupted", "external"]),
    /** The error with ids, timestamps and long numbers removed: equal signatures are the same failure. */
    signature: z.string(),
    error: z.string(),
    strategy: zaicodeJobRecoveryStrategySchema,
    sessionId: z.string().trim().min(1).optional(),
  })
  .strict();

export type ZaicodeJobRecoveryFailure = z.infer<typeof zaicodeJobRecoveryFailureSchema>;

/**
 * T52: the recovery ledger of one queue job. Progress is only what the host verified itself:
 * trusted gates that failed before and pass now, and delegated work that completed. Run time,
 * heartbeats, tokens, tool calls and file changes are never progress.
 */
export const zaicodeJobRecoverySchema = z
  .object({
    /** The last run this ledger has absorbed; every stopped run is absorbed once. */
    runId: z.string().trim().min(1).optional(),
    /** Failed runs (crash, interrupted) since the last verified progress; picks the strategy. */
    stall: z.number().int().nonnegative(),
    /** External stops (provider, route) since the last verified progress; only slows retries. */
    external: z.number().int().nonnegative(),
    strategy: zaicodeJobRecoveryStrategySchema,
    failures: z.array(zaicodeJobRecoveryFailureSchema).max(ZAICODE_JOB_RECOVERY_FAILURES_KEPT),
    /**
     * The best result of each trusted gate since the job's first measurement, keyed by gate id
     * and command: true once it passed in a run that broke none that passed before.
     */
    gates: z.record(z.string(), z.boolean()).optional(),
    /** Signatures of delegated tasks already counted as progress: the same task never counts twice. */
    delegated: z.array(z.string()).max(ZAICODE_JOB_RECOVERY_DELEGATED_KEPT).optional(),
    progress: z
      .object({ at: z.number(), runId: z.string().trim().min(1), evidence: z.array(z.string()).max(8) })
      .strict()
      .optional(),
    /** Every strategy was spent without progress: the job waits for a change of the project. */
    parked: z
      .object({ at: z.number(), reason: z.string(), revision: z.string().nullable() })
      .strict()
      .optional(),
  })
  .strict();

export type ZaicodeJobRecovery = z.infer<typeof zaicodeJobRecoverySchema>;

export const zaicodeJobSchema = z
  .object({
    id: z.string().trim().min(1),
    workspaceKey: z.string().trim().min(1),
    workspacePath: z.string().trim().min(1),
    workspaceIdentity: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1),
    title: z.string(),
    instructions: z.string().trim().min(1),
    status: zaicodeJobStatusSchema,
    priority: z.number().int(),
    sortOrder: z.number().int(),
    createdAt: z.number(),
    updatedAt: z.number(),
    queuedAt: z.number().optional(),
    startedAt: z.number().optional(),
    finishedAt: z.number().optional(),
    resultSummary: z.string().optional(),
    error: z.string().optional(),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
    attempt: z.number().int().nonnegative(),
    /** 持有当前 running 执行租约的 host 实例；用于重启回收与陈旧判定。 */
    hostId: z.string().trim().min(1).optional(),
    heartbeatAt: z.number().optional(),
    parentJobId: z.string().trim().min(1).optional(),
    retryOfJobId: z.string().trim().min(1).optional(),
    /**
     * T-243 / SRC-160:R003 — 委托出这个 helper 的父运行 id。它把"每个父运行多少个
     * helper"的配额锚定到一次运行而不是一条父任务行：同一行重跑（runId 变了）从零
     * 起算，配额也不会计入别的运行。只有委托路径会写它；普通任务与编排探针子任务没有。
     */
    delegatedFromRunId: z.string().trim().min(1).optional(),
    delegation: zaicodeJobDelegationSchema.optional(),
    actualModelSelection: modelSelectionSchema.optional(),
    auditMetadata: zaicodeJobAuditMetadataSchema.optional(),
    /** T52: recovery ledger of a queue-owned job (absent until a run of it stopped). */
    recovery: zaicodeJobRecoverySchema.optional(),
  })
  .strict();

export type ZaicodeJob = z.infer<typeof zaicodeJobSchema>;

export interface ZaicodeJobCreateInput {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  agentId: string;
  title: string;
  instructions: string;
  priority?: number;
  /** 直接入队（默认）或先存草稿。 */
  status?: Extract<ZaicodeJobStatus, "draft" | "queued">;
  /** 编排探针：子任务记录父任务 id；不实现递归派生。 */
  parentJobId?: string;
  /** 仅顶层 Coordinator 任务可带委托；服务端对子任务拒绝该字段。 */
  delegation?: ZaicodeJobDelegation;
  /** 重试血缘：指向被重试的原任务行。 */
  retryOfJobId?: string;
  auditMetadata?: ZaicodeJobAuditMetadata;
}

export interface ZaicodeJobUpdatePatch {
  title?: string;
  instructions?: string;
  priority?: number;
}

export interface ZaicodeJobListFilter {
  workspaceKey?: string;
  status?: ZaicodeJobStatus;
  agentId?: string;
  /**
   * T-248 / SRC-160:R010 — bounded read: at most this many rows, taken as the
   * NEWEST ones in the list's own order (created_at, sort_order), returned in
   * that same ascending order, so a bounded result is a suffix of the unbounded
   * one. Rows that are not yet terminal are never dropped by the window: the
   * repository adds the ones older than it, so live status counts stay exact.
   * Omitted (the default) reads every matching row, unchanged.
   */
  limit?: number;
}

/** 损坏/不可解释的持久化任务行：保留诊断，不当作正常任务使用。 */
export interface ZaicodeJobDiagnostic {
  jobId?: string;
  code: "invalid-job";
  message: string;
}

export interface ZaicodeJobListResult {
  jobs: ZaicodeJob[];
  diagnostics: ZaicodeJobDiagnostic[];
}

/** SAIHOME counts are durable status/time facts, not a count of a truncated job window. */
export interface ZaicodeHomeQueueCounts {
  running: number;
  ready: number;
  waiting: number;
  blocked: number;
  doneToday: number;
  failedToday: number;
}

/** T-254: one local-host queue overview; current work plus a bounded recent tail. */
export interface ZaicodeHomeQueueOverview extends ZaicodeJobListResult {
  /** Durable status/time facts; malformed selected metadata is reported in diagnostics. */
  counts: ZaicodeHomeQueueCounts;
  /** Completed strictly within the preceding 24 hours at host capturedAt. */
  doneLast24h: number;
  dayStart: number;
  capturedAt: number;
}

/**
 * Hit and go (SRC-038): an agent's task that is empty runs this -- continue
 * the SAIPEN board until only human work is left.
 */
export const ZAICODE_HIT_AND_GO_PROMPT = "/goal cc all";

/** Bare SAIPEN shortcuts (and their Cyrillic twins) that are commands, not task text. */
const ZAICODE_BARE_SHORTCUTS = new Set([
  "cc",
  "ccc",
  "сс",
  "ссс",
  "sss",
  "st",
  "tt",
  "hh",
  "aa",
  "аа",
  "zz",
  "gg",
  "ff",
  "xx",
  "vv",
  "qq",
  "qqq",
  "ee",
  "еее",
  "ее",
  "pp",
  "рр",
  "хх",
  "dd",
  "sc",
  "saiwiki",
  "saitranslate",
  "saitest",
  "saihunt",
]);

/**
 * Whether a task text is a command the runtime or SAIPEN runs as is (a slash
 * command such as `/goal cc all`, or a bare shortcut such as `cc`). Such a
 * text must reach the agent alone and first: wrapped in a persona paragraph a
 * slash command is plain prose, and SAIPEN's operator template would file it
 * as a brand-new ticket.
 */
export function isZaicodeRawCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  return ZAICODE_BARE_SHORTCUTS.has(trimmed.toLowerCase());
}

/** The text an agent is given: its task, or hit-and-go when the task is empty. */
export function zaicodeJobTaskText(instructions: string): string {
  return instructions.trim() || ZAICODE_HIT_AND_GO_PROMPT;
}
