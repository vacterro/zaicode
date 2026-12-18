/* eslint-disable max-lines -- SRC-161:W2-001 put two recovery statements into the owner that arms
   them: the shutdown lease release in dispose(), and the bounded stale-running reaper on the
   heartbeat this service already runs. This file held exactly the 400 logical-line ceiling before
   them, and keeping them beside the host-owned execution truth beats an eleven-line module. */
import { randomUUID } from "node:crypto";
import {
  ZAICODE_JOB_CONCURRENCY_DEFAULT,
  ZAICODE_JOB_CONCURRENCY_MAX,
  ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT,
  ZAICODE_JOB_GLOBAL_CONCURRENCY_MAX,
  ZAICODE_GLOBAL_CONCURRENCY_SETTING_KEY,
  ZAICODE_JOB_HEARTBEAT_STALE_MS as HEARTBEAT_STALE_MS,
  ZAICODE_DISABLED_WORKSPACES_SETTING_KEY,
  isZaicodeJobTerminal,
  isZaicodeWorkspaceDisabled,
  normalizeZaicodeDisabledWorkspaces,
  setZaicodeWorkspaceDisabledIn,
  mapTaskOutcomeToZaicodeJobStatus,
  zaicodeJobSchema,
  type ZaicodeAgentDefinition,
  type ZaicodeJob,
  type ZaicodeJobCreateInput,
  type ZaicodeJobListFilter,
  type ZaicodeJobListResult,
  type ZaicodeHomeQueueOverview,
  type ZaicodeJobUpdatePatch,
  type ZaicodeDelegationPolicy,
} from "@zcode/shared";
import {
  delegateZaicodeJobFromRun,
  readZaicodeDelegationPolicy,
  writeZaicodeDelegationPolicy,
  type ZaicodeDelegationResult,
} from "./zaicodeJobDelegation.js";
import type {
  ZaicodeJobRunOutcomeInput,
  IZaicodeJobService,
  ZaicodeJobExecutor,
} from "./zaicodeJobs.js";
import type { ZaicodeJobRepo } from "./zaicodeJobRepo.js";
import { cancelZaicodeJob, retainZaicodeCancellationFailure } from "./zaicodeJobCancellation.js";

import {
  absorbZaicodeRun,
  describeZaicodeRecoverySpent,
  isZaicodeJobAutoRecoverable,
  isZaicodeQueueOwnedJob,
  isZaicodeRecoverableRunError,
  isZaicodeRecoverySpent,
  needsZaicodeRecoveryAbsorb,
  resetZaicodeRecoveryForResume,
  zaicodeDelegatedTaskSignature,
  zaicodeRunStopKind,
  ZAICODE_JOB_RECOVERABLE_PREFIX,
  ZAICODE_UNVERIFIED_COMPLETION_PREFIX,
} from "./zaicodeJobRecovery.js";

const MAX_CONCURRENCY_SETTING_KEY = "max_concurrency_per_workspace";
/** 自动驾驶：入队 / 完成 / 恢复后自动按并发上限派发；默认开启，"0" 关闭。 */
const AUTO_RUN_SETTING_KEY = "auto_run";
const HEARTBEAT_INTERVAL_MS = 30_000;
/** How often a parked job's project is read for a change that justifies a new attempt. */
const PARKED_CHECK_MS = 10 * 60_000;

type ZaicodeGateResults = Record<string, boolean>;

interface ZaicodeJobServiceDeps {
  repo: ZaicodeJobRepo;
  /** agent 定义读取（由 node 装配注入 agent 服务）；派发前校验存在且启用。 */
  getAgent: (agentId: string) => Promise<ZaicodeAgentDefinition | null>;
  /** 全部 agent 定义：运行时委托按角色挑选 helper。 */
  listAgents?: () => Promise<ZaicodeAgentDefinition[]>;
  /** 子任务到达终态：host 把结果送回发起委托的运行（spool 回执）。 */
  onChildFinished?: (child: ZaicodeJob) => void;
  /** host 注入的真实执行器；未装配时派发落入 blocked，不假装开始。 */
  getExecutor: () => ZaicodeJobExecutor | null;
  /** Optional dispatch predicate / fence; false holds job in queued state. */
  canDispatch?: (job: ZaicodeJob) => boolean | Promise<boolean>;
  /** Optional batch capacity resolver; provides batch-level workerCapacity. */
  getBatchCapacity?: (batchId: string) => Promise<number | null | undefined> | number | null | undefined;
  readCapacity?: (running: number, age: number) => Promise<number>;
  /**
   * T52: run the project's trusted gates (`.zcode/audit-gates.json`) and say which pass; null when
   * it has no usable gate set. The host runs them: a worker's word is never a gate result.
   */
  measureGates?: (workspacePath: string, signal: AbortSignal) => Promise<ZaicodeGateResults | null>;
  readPersistedRunStop?: (sessionId: string, inputId: string) => boolean;
  /** T52: the project's current revision (Git HEAD); null when it has none. */
  readWorkspaceRevision?: (workspacePath: string) => Promise<string | null>;
  now?: () => number;
  logger?: { warn(message: string, error?: unknown): void };
  onJobsChanged?: () => void;
}

interface RunningHandle {
  runId: string;
  stop?: () => Promise<void>;
}

/**
 * ZAICODE 任务队列服务（handoff M7/M9）。
 *
 * 唯一权威所有者：队列存储。原子认领保证同一任务不会被派发两次；
 * 终态写入携带 runId+attempt，陈旧完成无法覆盖新重试；
 * 心跳租约让崩溃/重启后的 running 行可被解释地回收为 blocked。
 */
export class ZaicodeJobService implements IZaicodeJobService {
  private readonly hostId = randomUUID();
  private readonly runningHandles = new Map<string, RunningHandle>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private dispatchFilter: ((job: ZaicodeJob) => boolean | Promise<boolean>) | null = null;
  /** One gate measurement per project at a time; a stopped run waits for one that began after it. */
  private readonly gateMeasurements = new Map<
    string,
    { startedAt: number; settled: boolean; gates: ZaicodeGateResults | null; abort: AbortController }
  >();
  private readonly parkedChecks = new Map<string, number>();
  private batchCapacityResolver: ((batchId: string) => Promise<number | null | undefined> | number | null | undefined) | null = null;

  constructor(private readonly deps: ZaicodeJobServiceDeps) {}

  setDispatchFilter(filter: ((job: ZaicodeJob) => boolean | Promise<boolean>) | null): void {
    this.dispatchFilter = filter;
  }

  setBatchCapacityResolver(
    resolver: ((batchId: string) => Promise<number | null | undefined> | number | null | undefined) | null,
  ): void {
    this.batchCapacityResolver = resolver;
  }

  private async isDispatchAllowed(job: ZaicodeJob): Promise<boolean> {
    if (this.deps.canDispatch && !(await this.deps.canDispatch(job))) {
      return false;
    }
    if (this.dispatchFilter && !(await this.dispatchFilter(job))) {
      return false;
    }
    return true;
  }

  // T-252 / W2-005 — dispose 后旧 startup/autopump 的 await 续体不能发起新 repo 初始化。
  private assertActive(): void {
    if (this.disposed)
      throw new Error("ZaicodeJobService service_disposed: create a fresh service after shutdown");
  }

  private async ensureRepoReady(): Promise<void> {
    this.assertActive();
    await this.deps.repo.ensureReady();
    this.assertActive();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private emitChanged(): void {
    try {
      this.deps.onJobsChanged?.();
    } catch {
      // 广播钩子失败不影响队列事实。
    }
  }

  private log(message: string, error?: unknown): void {
    this.deps.logger?.warn(message, error);
  }

  /** 装配入口：迁移就绪、回收陈旧 running、启动执行心跳。 */
  async ensureReady(): Promise<void> {
    await this.ensureRepoReady();
    if (this.heartbeatTimer) return;
    await this.reconcileStaleRuns();
    this.assertActive();
    this.startHeartbeat();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    // A gate run is a child process of this app: it must not outlive it.
    for (const measurement of this.gateMeasurements.values()) measurement.abort.abort();
    this.gateMeasurements.clear();
    // A process that is shutting down knows its own leases are dead. Releasing them here closes
    // the fast-restart hole SRC-161:W2-001 names: shutdown stops the terminal-event owner before
    // the runtime dies, so nothing writes a terminal outcome, and a lease that is still under
    // the two-minute stale window would otherwise be trusted by the next start forever. The
    // outcome is unknown, so the row becomes truthfully recoverable (`blocked`), never a
    // manufactured success or failure.
    try {
      const released = this.deps.repo.releaseRunningForHost(
        this.hostId,
        this.now(),
        "interrupted_by_shutdown",
      );
      if (released > 0)
        this.log(`ZAICODE 队列在退出时释放了 ${released} 个 running 任务 -> blocked`);
    } catch (error) {
      this.log("ZAICODE 队列退出释放失败", error);
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      try {
        // Bounded reaper on the heartbeat this service already owns: startup reconcile alone left a
        // crashed/ungraceful host's row `running` (and holding a concurrency slot) until the next
        // start, which never comes if the app stays up (SRC-161:W2-001). Same owner, same timer,
        // same method as startup -- no second scheduler and no second copy of the reaper.
        void this.reconcileStaleRuns().catch((error: unknown) =>
          this.log("ZAICODE 队列回收失败", error),
        );
      } catch (error) {
        this.log("ZAICODE 队列心跳写入失败", error);
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  async list(filter: ZaicodeJobListFilter = {}): Promise<ZaicodeJobListResult> {
    await this.ensureRepoReady();
    return this.deps.repo.list(filter);
  }

  async getHomeOverview(dayStart: number, recentLimit = 20): Promise<ZaicodeHomeQueueOverview> {
    await this.ensureRepoReady();
    const now = this.now();
    if (
      !Number.isFinite(dayStart) ||
      dayStart < 0 ||
      dayStart > now ||
      now - dayStart > 26 * 3_600_000
    ) {
      throw new Error("Invalid home dayStart: expected local midnight within the last 26 hours.");
    }
    const limit = Number.isFinite(recentLimit)
      ? Math.min(200, Math.max(1, Math.trunc(recentLimit)))
      : 20;
    return this.deps.repo.getHomeOverview({ dayStart, now, recentLimit: limit });
  }

  async get(jobId: string): Promise<ZaicodeJob | null> {
    await this.ensureRepoReady();
    return this.deps.repo.get(jobId);
  }

  async create(input: ZaicodeJobCreateInput): Promise<ZaicodeJob> {
    await this.ensureRepoReady();
    const job = this.buildJob(input);
    await this.deps.repo.create(job);
    this.emitChanged();
    // 子任务由 delegateToChild 显式 pump；这里只处理顶层入队。
    if (job.status === "queued" && !input.parentJobId) this.autoPump(job.workspaceKey);
    return job;
  }

  private buildJob(input: ZaicodeJobCreateInput, delegatedFromRunId?: string): ZaicodeJob {
    const now = this.now();
    const status = input.status ?? "queued";
    return zaicodeJobSchema.parse({
      id: `zaicode-job:${randomUUID()}`,
      workspaceKey: input.workspaceKey,
      workspacePath: input.workspacePath,
      workspaceIdentity: input.workspaceIdentity,
      agentId: input.agentId,
      title: input.title.trim(),
      instructions: input.instructions.trim(),
      status,
      priority: input.priority ?? 0,
      sortOrder: this.deps.repo.nextSortOrder(input.workspaceKey),
      createdAt: now,
      updatedAt: now,
      queuedAt: status === "queued" ? now : undefined,
      attempt: 0,
      parentJobId: input.parentJobId,
      retryOfJobId: input.retryOfJobId,
      delegatedFromRunId,
      // 只允许顶层任务带委托：子任务委托一律拒绝，深度恒为 1。
      delegation: input.parentJobId ? undefined : input.delegation,
      auditMetadata: input.auditMetadata,
    });
  }

  /**
   * T-243 / SRC-160:R003 — 委托子任务的唯一写路径：委托运行和"这一运行还剩几个 helper"
   * 的配额判定随行一起进同一条 SQL（见 ZaicodeJobRepo.createDelegatedChild）。
   * 返回 null 表示配额已满且没有行写入；调用方按 budget_exhausted 上报，绝不超发。
   */
  private async createDelegatedChild(
    input: ZaicodeJobCreateInput,
    delegatingRunId: string,
    maxPerRun: number,
  ): Promise<ZaicodeJob | null> {
    await this.ensureRepoReady();
    const job = this.buildJob(input, delegatingRunId);
    if (!(await this.deps.repo.createDelegatedChild(job, maxPerRun))) return null;
    this.emitChanged();
    return job;
  }

  /**
   * 自动驾驶派发：不阻塞调用方（入队 / 回写立即返回），失败只记日志，
   * 队列事实仍以存储为准，操作员随时可手动 pump。
   */
  private autoPump(workspaceKey: string): void {
    void this.getAutoRun()
      .then((enabled) => (enabled ? this.pump(workspaceKey, true) : undefined))
      .catch((error: unknown) => this.log(`ZAICODE 自动派发失败: ${workspaceKey}`, error));
  }

  /**
   * A freed GLOBAL slot does not necessarily belong to the workspace whose job
   * just finished. Pumping only that workspace left a queued job in another
   * workspace parked forever (five Director projects with the default global
   * limit 4: the fifth review never started). Same bounded dispatch path,
   * applied to every eligible workspace.
   */
  private autoPumpAll(): void {
    void this.getAutoRun()
      .then((enabled) => (enabled ? this.pumpAll(true) : undefined))
      .catch((error: unknown) => this.log("ZAICODE 自动派发失败（全局空闲槽）", error));
  }

  async getAutoRun(): Promise<boolean> {
    await this.ensureRepoReady();
    return this.deps.repo.getSetting(AUTO_RUN_SETTING_KEY) !== "0";
  }

  async setAutoRun(enabled: boolean): Promise<boolean> {
    await this.ensureRepoReady();
    this.deps.repo.setSetting(AUTO_RUN_SETTING_KEY, enabled ? "1" : "0", this.now());
    this.emitChanged();
    // T-620: enabling automation must WAKE the work that is already queued.
    // Before this, every job created while auto-run was off stayed queued
    // forever, because nothing else re-pumps an existing backlog.
    if (enabled) {
      try {
        await this.pumpAll(true);
      } catch (error) {
        this.log("ZAICODE 自动派发启用后唤醒失败", error);
      }
    }
    return enabled;
  }

  async update(jobId: string, patch: ZaicodeJobUpdatePatch): Promise<ZaicodeJob | null> {
    await this.ensureRepoReady();
    const job = await this.deps.repo.updateEditable(jobId, patch, this.now());
    if (job) this.emitChanged();
    return job;
  }

  async reorder(jobId: string, direction: "up" | "down"): Promise<boolean> {
    await this.ensureRepoReady();
    const applied = await this.deps.repo.swapOrder(jobId, direction, this.now());
    if (applied) this.emitChanged();
    return applied;
  }

  async dispatch(jobId: string, automatic = false): Promise<ZaicodeJob | null> {
    await this.ensureRepoReady();
    const current = await this.deps.repo.get(jobId);
    if (!current) throw new Error(`ZAICODE 任务不存在: ${jobId}`);
    if (current.status !== "queued" && current.status !== "ready") return current;
    if (!(await this.isDispatchAllowed(current))) {
      return current;
    }

    const agent = await this.deps.getAgent(current.agentId);
    if (!agent || !agent.enabled) {
      return this.deps.repo.blockForDispatch(
        jobId,
        agent ? `agent_disabled: ${current.agentId}` : `agent_missing: ${current.agentId}`,
        this.now(),
      );
    }

    let globalLimit = await this.getGlobalConcurrency();
    if (automatic && this.deps.readCapacity && isZaicodeQueueOwnedJob(current)) {
      const running = this.deps.repo.countRunning();
      const age = Math.max(0, this.now() - (current.queuedAt ?? current.createdAt));
      globalLimit = Math.min(globalLimit, await this.deps.readCapacity(running, age));
      if (running >= globalLimit) return current;
    }
    const workspaceLimit = await this.getMaxConcurrency();
    let batchLimit: number | null | undefined;
    const batchId = current.auditMetadata?.batchId;
    if (batchId) {
      if (this.batchCapacityResolver) {
        batchLimit = await this.batchCapacityResolver(batchId);
      } else if (this.deps.getBatchCapacity) {
        batchLimit = await this.deps.getBatchCapacity(batchId);
      }
    }

    const executor = this.deps.getExecutor();
    // T252: 旧队列残留的 session 不代表恢复授权；仅接受明确的中断原因。
    const recovering = isZaicodeQueueOwnedJob(current) && (
      current.error === "interrupted_by_restart" || current.error === "interrupted_by_shutdown" ||
      current.error?.startsWith(ZAICODE_JOB_RECOVERABLE_PREFIX) === true
    );
    // T52: a fresh-worker strategy leaves the session that kept failing behind.
    const continueSessionId =
      recovering && current.recovery?.strategy !== "fresh" ? current.sessionId : undefined;
    if (executor?.routeHold) {
      const hold = await executor.routeHold({ job: current, agent, continueSessionId, recovering })
        .catch((error: unknown) => ({ reason: String(error) }));
      if (hold) {
        const note = recovering ? ZAICODE_JOB_RECOVERABLE_PREFIX + hold.reason : hold.reason;
        this.deps.repo.noteWaiting(jobId, note, this.now());
        return this.deps.repo.get(jobId);
      }
    }
    this.assertActive();
    if (automatic && (this.deps.repo.getSetting(AUTO_RUN_SETTING_KEY) === "0" ||
      isZaicodeWorkspaceDisabled(normalizeZaicodeDisabledWorkspaces(
        this.deps.repo.getSetting(ZAICODE_DISABLED_WORKSPACES_SETTING_KEY)), current.workspaceKey))) {
      return this.deps.repo.get(jobId);
    }
    const runId = randomUUID();
    const claimed = await this.deps.repo.claimForDispatch({
      jobId,
      runId,
      hostId: this.hostId,
      now: this.now(),
      expectedAttempt: current.attempt,
      continueSessionId,
      maxGlobalConcurrency: globalLimit,
      maxWorkspaceConcurrency: workspaceLimit,
      maxBatchConcurrency: batchLimit ?? undefined,
      batchId: batchId ?? undefined,
    });
    if (!claimed) {
      // 已有派发者抢到、并发容量已满或状态已变化：返回当前事实，不产生第二次执行。
      return this.deps.repo.get(jobId);
    }

    if (!executor) {
      const blocked = await this.deps.repo.markBlocked({
        jobId,
        runId,
        attempt: claimed.attempt,
        error: "dispatch_unavailable: 当前 host 未装配 ZAICODE 执行器",
        now: this.now(),
      });
      this.emitChanged();
      return blocked;
    }

    try {
      const handle = await executor({
        job: claimed,
        agent,
        continueSessionId,
        recovering,
        bindSession: async (sessionId) => {
          this.assertActive();
          if (!(await this.deps.repo.attachSession({ jobId, runId, sessionId, now: this.now() }))) {
            throw new Error("job_lease_lost");
          }
        },
      });
      // cancel 可先于执行器返回。先登记 stop，再检查持久队列，避免迟到的会话逃过取消。
      if (handle.stop) this.runningHandles.set(jobId, { runId, stop: handle.stop });
      const accepted = await this.deps.repo.get(jobId);
      if (accepted?.status === "cancelled" || accepted?.runId !== runId) {
        await handle.stop?.();
        if (this.runningHandles.get(jobId)?.runId === runId) this.runningHandles.delete(jobId);
        this.emitChanged();
        return accepted;
      }
      if (!accepted || accepted.status !== "running") {
        if (this.runningHandles.get(jobId)?.runId === runId) this.runningHandles.delete(jobId);
        return accepted;
      }
      await this.deps.repo.attachSession({
        jobId,
        runId,
        sessionId: handle.sessionId,
        actualModelSelection: handle.actualModelSelection,
        now: this.now(),
      });
      this.emitChanged();
      return this.deps.repo.get(jobId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        await retainZaicodeCancellationFailure(
          this.deps.repo,
          this.runningHandles.has(jobId),
          jobId,
          message,
          this.now(),
        )
      ) {
        this.emitChanged();
        return this.deps.repo.get(jobId);
      }
      if (isZaicodeQueueOwnedJob(claimed) && isZaicodeRecoverableRunError(message)) {
        const blocked = await this.deps.repo.markBlocked({
          jobId, runId, attempt: claimed.attempt, now: this.now(),
          error: ZAICODE_JOB_RECOVERABLE_PREFIX + message,
        });
        this.emitChanged();
        return blocked;
      }
      await this.deps.repo.markTerminal({
        jobId,
        runId,
        attempt: claimed.attempt,
        status: "failed",
        error: `dispatch_failed: ${message}`,
        now: this.now(),
      });
      this.log(`ZAICODE 任务派发失败: ${jobId}`, error);
      this.emitChanged();
      return this.deps.repo.get(jobId);
    }
  }

  /**
   * T32: a job's owner -- a running Director or audit autopilot awaiting the
   * review or wave it queued -- starts that one job the way the operator's Run
   * does. "Autopilot: off" stops the queue from draining ITSELF; it never meant
   * that work the operator explicitly started (a Director mission) waits
   * forever, which is what left a watching Director doing nothing. Everything
   * else still governs: a project the operator switched off waits, and the
   * dispatch filter, the concurrency limits and the single-flight claim apply.
   */
  async dispatchForOwner(jobId: string): Promise<ZaicodeJob | null> {
    await this.ensureRepoReady();
    const current = await this.deps.repo.get(jobId);
    if (!current || (current.status !== "queued" && current.status !== "ready")) return current;
    // 只有审计及 Director 任务允许由专属所有者绕过队列自动运行开关。
    if (isZaicodeQueueOwnedJob(current)) return current;
    if (isZaicodeWorkspaceDisabled(await this.getDisabledWorkspaces(), current.workspaceKey)) return current;
    return this.dispatch(jobId);
  }

  async pump(workspaceKey: string, automatic = false): Promise<ZaicodeJob[]> {
    await this.ensureRepoReady();
    // A project the operator switched off is invisible to automatic work; its jobs wait.
    if (isZaicodeWorkspaceDisabled(await this.getDisabledWorkspaces(), workspaceKey)) return [];
    const globalLimit = await this.getGlobalConcurrency();
    if (this.deps.repo.countRunning() >= globalLimit) return [];
    const limit = await this.getMaxConcurrency();
    const dispatched: ZaicodeJob[] = [];
    let guard = limit * 2 + 8;
    for (;;) {
      if (this.deps.repo.countRunning() >= globalLimit) break;
      if (this.deps.repo.countRunning(workspaceKey) >= limit) break;
      if (guard-- <= 0) break;
      const candidates = this.deps.repo.eligibleCandidates(workspaceKey);
      let dispatchedThisRound = false;
      for (const next of candidates) {
        if (this.deps.repo.countRunning() >= globalLimit) break;
        if (this.deps.repo.countRunning(workspaceKey) >= limit) break;
        if (!(await this.isDispatchAllowed(next))) continue;
        if (next.auditMetadata?.directorMirror) continue;
        const job = await this.dispatch(next.id, automatic);
        if (job?.status === "running") {
          dispatched.push(job);
          dispatchedThisRound = true;
          break;
        }
      }
      if (!dispatchedThisRound) break;
    }
    return dispatched;
  }

  async pumpAll(automatic = false): Promise<ZaicodeJob[]> {
    await this.ensureRepoReady();
    const globalLimit = await this.getGlobalConcurrency();
    const disabled = await this.getDisabledWorkspaces();
    const workspaces = this.deps.repo.listEligibleWorkspaces();
    const dispatched: ZaicodeJob[] = [];
    let dispatchedAny = true;
    let guard = globalLimit * 4 + 16;
    while (dispatchedAny && guard-- > 0) {
      dispatchedAny = false;
      if (this.deps.repo.countRunning() >= globalLimit) break;
      for (const workspaceKey of workspaces) {
        if (this.deps.repo.countRunning() >= globalLimit) break;
        if (isZaicodeWorkspaceDisabled(disabled, workspaceKey)) continue;
        const workspaceLimit = await this.getMaxConcurrency();
        if (this.deps.repo.countRunning(workspaceKey) >= workspaceLimit) continue;
        const candidates = this.deps.repo.eligibleCandidates(workspaceKey);
        for (const next of candidates) {
          if (this.deps.repo.countRunning() >= globalLimit) break;
          if (this.deps.repo.countRunning(workspaceKey) >= workspaceLimit) break;
          if (!(await this.isDispatchAllowed(next))) continue;
          if (next.auditMetadata?.directorMirror) continue;
          const job = await this.dispatch(next.id, automatic);
          if (job?.status === "running") {
            dispatched.push(job);
            dispatchedAny = true;
            break;
          }
        }
      }
    }
    return dispatched;
  }

  async cancel(jobId: string): Promise<ZaicodeJob | null> {
    this.assertActive();
    return cancelZaicodeJob({
      repo: this.deps.repo,
      handles: this.runningHandles,
      jobId,
      now: () => this.now(),
      emitChanged: () => this.emitChanged(),
      log: (message, error) => this.log(message, error),
    });
  }

  async retry(jobId: string): Promise<ZaicodeJob> {
    await this.ensureRepoReady();
    const current = await this.deps.repo.get(jobId);
    if (!current) throw new Error(`ZAICODE 任务不存在: ${jobId}`);
    if (
      (current.status === "cancelled" && this.runningHandles.has(jobId)) ||
      current.error?.startsWith("cancel_stop_failed:")
    )
      throw new Error("Retry cancellation before starting another attempt.");
    if (!isZaicodeJobTerminal(current.status) && current.status !== "blocked") {
      throw new Error(`仅终态或 blocked 任务可重试: ${current.status}`);
    }
    const created = await this.create({
      workspaceKey: current.workspaceKey,
      workspacePath: current.workspacePath,
      workspaceIdentity: current.workspaceIdentity,
      agentId: current.agentId,
      title: current.title,
      instructions: current.instructions,
      priority: current.priority,
      status: "queued",
      parentJobId: current.parentJobId,
      delegation: current.delegation,
      retryOfJobId: current.id,
      auditMetadata: current.auditMetadata,
    });
    return created;
  }

  async resume(jobId: string): Promise<ZaicodeJob | null> {
    await this.ensureRepoReady();
    const before = await this.deps.repo.get(jobId);
    const recovery = before?.recovery ? resetZaicodeRecoveryForResume(before.recovery) : undefined;
    const job = await this.deps.repo.resumeBlocked(jobId, this.now(), recovery);
    if (job?.status === "queued") this.parkedChecks.delete(job.id);
    if (job && job.status === "queued") {
      this.emitChanged();
      this.autoPump(job.workspaceKey);
    }
    return job;
  }

  async remove(jobId: string): Promise<boolean> {
    await this.ensureRepoReady();
    const current = await this.deps.repo.get(jobId);
    if (this.runningHandles.has(jobId) || current?.error?.startsWith("cancel_stop_failed:"))
      throw new Error("Retry cancellation before removing this task.");
    const removed = await this.deps.repo.remove(jobId);
    if (removed) {
      this.emitChanged();
    }
    return removed;
  }

  async reconcileStaleRuns(): Promise<number> {
    await this.ensureRepoReady();
    // 休眠或时钟跳变后先续本实例的租约，避免回收仍在执行的工作。重启后 hostId 必然不同。
    const now = this.now();
    this.deps.repo.heartbeat(this.hostId, now);
    const reclaimed = this.deps.repo.reclaimStaleRunning(now, HEARTBEAT_STALE_MS);
    if (reclaimed > 0) {
      this.log(`ZAICODE 队列回收了 ${reclaimed} 个无心跳 running 任务 -> blocked`);
      this.emitChanged();
    }
    await this.recoverStoppedRuns();
    return reclaimed;
  }

  /**
   * T52: the recovery owner's one pass over stopped runs. Each is absorbed into its ledger once
   * (with what the host verified about it), a job whose strategies are spent is parked, one whose
   * delay is over goes back to the queue, and a parked job whose project changed is reopened.
   */
  private async recoverStoppedRuns(): Promise<void> {
    if (!this.deps.getExecutor() || !(await this.getAutoRun())) return;
    const disabled = await this.getDisabledWorkspaces();
    this.assertActive();
    for (const job of this.deps.repo.listInterruptedRuns()) {
      if (isZaicodeWorkspaceDisabled(disabled, job.workspaceKey)) continue;
      await this.recoverStoppedRun(job);
    }
    await this.reopenChangedParkedRuns(disabled);
    await this.pumpAll(true);
  }

  private async recoverStoppedRun(job: ZaicodeJob): Promise<void> {
    if (job.sessionId && job.runId && this.deps.readPersistedRunStop?.(job.sessionId, job.runId)) {
      if (this.deps.repo.cancelInterruptedRun(job, this.now())) {
        const stopped = await this.deps.repo.get(job.id);
        if (stopped?.parentJobId) {
          try {
            this.deps.onChildFinished?.(stopped);
          } catch (error) {
            this.log(`ZAICODE 子任务回执失败: child=${job.id}`, error);
          }
        }
        this.emitChanged();
      }
      return;
    }
    let current = job;
    if (needsZaicodeRecoveryAbsorb(current)) {
      const kind = zaicodeRunStopKind(current.error);
      let gates: ZaicodeGateResults | null = null;
      if ((kind === "crash" || kind === "interrupted") && this.deps.measureGates) {
        const measured = this.gatesMeasuredAfter(current.workspacePath, current.updatedAt);
        if (!measured.ready) return;
        gates = measured.gates;
      }
      const completedChildren = current.startedAt === undefined
        ? []
        : this.deps.repo.listCompletedChildTasks(current.id, current.startedAt).map(zaicodeDelegatedTaskSignature);
      const recovery = absorbZaicodeRun(current, { gates, completedChildren }, this.now());
      if (!this.deps.repo.writeRecovery(current, recovery)) return;
      current = { ...current, recovery };
      const progress = recovery.progress;
      if (progress && progress.runId === current.runId)
        this.log(`ZAICODE 队列: ${current.id} verified progress: ${progress.evidence.join("; ")}`);
      if (isZaicodeRecoverySpent(recovery)) {
        const reason = describeZaicodeRecoverySpent(recovery);
        const revision = await this.readRevision(current.workspacePath);
        const parked = { ...recovery, parked: { at: this.now(), reason, revision } };
        if (this.deps.repo.parkWithoutProgress(current, parked, reason, this.now())) {
          this.log(`ZAICODE 队列: ${current.id} ${reason}`);
          this.emitChanged();
        }
        return;
      }
      this.emitChanged();
    }
    if (isZaicodeJobAutoRecoverable(current, this.now()) && this.deps.repo.requeueInterrupted(current, this.now())) {
      this.emitChanged();
    }
  }

  /** The project's gate results from a measurement that began after `stoppedAt`; starts one if needed. */
  private gatesMeasuredAfter(
    workspacePath: string,
    stoppedAt: number,
  ): { ready: true; gates: ZaicodeGateResults | null } | { ready: false } {
    const existing = this.gateMeasurements.get(workspacePath);
    if (existing && existing.startedAt >= stoppedAt) {
      return existing.settled ? { ready: true, gates: existing.gates } : { ready: false };
    }
    if (existing && !existing.settled) return { ready: false };
    const measurement = { startedAt: this.now(), settled: false, gates: null as ZaicodeGateResults | null, abort: new AbortController() };
    this.gateMeasurements.set(workspacePath, measurement);
    void this.deps.measureGates!(workspacePath, measurement.abort.signal)
      .catch((error: unknown) => {
        this.log(`ZAICODE 队列: gates of ${workspacePath} could not run`, error);
        return null;
      })
      .then((gates) => {
        measurement.gates = gates;
        measurement.settled = true;
        if (this.disposed) return;
        // The runs that waited for this measurement go on now, not at the next heartbeat.
        void this.recoverStoppedRuns().catch((error: unknown) => this.log("ZAICODE 队列恢复失败", error));
      });
    return { ready: false };
  }

  private async readRevision(workspacePath: string): Promise<string | null> {
    if (!this.deps.readWorkspaceRevision) return null;
    try {
      return await this.deps.readWorkspaceRevision(workspacePath);
    } catch {
      return null;
    }
  }

  /**
   * A parked job gets a new attempt when its project changed (a new commit): that attempt is no
   * identical retry. A project without a revision waits for Resume.
   */
  private async reopenChangedParkedRuns(disabled: readonly string[]): Promise<void> {
    if (!this.deps.readWorkspaceRevision) return;
    for (const job of this.deps.repo.listParkedRuns()) {
      const parked = job.recovery?.parked;
      if (!parked?.revision || isZaicodeWorkspaceDisabled(disabled, job.workspaceKey)) continue;
      const now = this.now();
      if (now - (this.parkedChecks.get(job.id) ?? 0) < PARKED_CHECK_MS) continue;
      this.parkedChecks.set(job.id, now);
      const revision = await this.readRevision(job.workspacePath);
      if (!revision || revision === parked.revision) continue;
      const { parked: _parked, ...rest } = job.recovery!;
      // The reopened run carries the evidence; one more failure keeps it, then a fresh worker.
      const recovery = { ...rest, stall: 1, external: 0, strategy: "evidence" as const };
      const note =
        `${ZAICODE_JOB_RECOVERABLE_PREFIX}the project changed (${parked.revision.slice(0, 9)} -> ` +
        `${revision.slice(0, 9)}) after this job stopped without progress; it goes on with the failure evidence`;
      if (this.deps.repo.reopenParked(job, recovery, note, now)) {
        this.parkedChecks.delete(job.id);
        this.emitChanged();
      }
    }
  }

  async getDisabledWorkspaces(): Promise<string[]> {
    await this.ensureRepoReady();
    return normalizeZaicodeDisabledWorkspaces(
      this.deps.repo.getSetting(ZAICODE_DISABLED_WORKSPACES_SETTING_KEY),
    );
  }

  async setWorkspaceDisabled(workspaceKey: string, disabled: boolean): Promise<string[]> {
    const next = setZaicodeWorkspaceDisabledIn(
      await this.getDisabledWorkspaces(),
      workspaceKey,
      disabled,
    );
    this.deps.repo.setSetting(
      ZAICODE_DISABLED_WORKSPACES_SETTING_KEY,
      JSON.stringify(next),
      this.now(),
    );
    this.emitChanged();
    // Switching a project back on lets its waiting jobs run (when Autopilot is on).
    if (!disabled) this.autoPump(workspaceKey);
    return next;
  }

  async getMaxConcurrency(): Promise<number> {
    await this.ensureRepoReady();
    const raw = this.deps.repo.getSetting(MAX_CONCURRENCY_SETTING_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < 1) return ZAICODE_JOB_CONCURRENCY_DEFAULT;
    return Math.min(parsed, ZAICODE_JOB_CONCURRENCY_MAX);
  }

  async setMaxConcurrency(value: number): Promise<number> {
    await this.ensureRepoReady();
    const clamped = Math.min(
      Math.max(Math.trunc(Number.isFinite(value) ? value : ZAICODE_JOB_CONCURRENCY_DEFAULT), 1),
      ZAICODE_JOB_CONCURRENCY_MAX,
    );
    this.deps.repo.setSetting(MAX_CONCURRENCY_SETTING_KEY, String(clamped), this.now());
    this.emitChanged();
    return clamped;
  }

  async getGlobalConcurrency(): Promise<number> {
    await this.ensureRepoReady();
    const raw = this.deps.repo.getSetting(ZAICODE_GLOBAL_CONCURRENCY_SETTING_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < 1) return ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT;
    return Math.min(parsed, ZAICODE_JOB_GLOBAL_CONCURRENCY_MAX);
  }

  async setGlobalConcurrency(value: number): Promise<number> {
    await this.ensureRepoReady();
    const clamped = Math.min(
      Math.max(
        Math.trunc(Number.isFinite(value) ? value : ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT),
        1,
      ),
      ZAICODE_JOB_GLOBAL_CONCURRENCY_MAX,
    );
    this.deps.repo.setSetting(ZAICODE_GLOBAL_CONCURRENCY_SETTING_KEY, String(clamped), this.now());
    this.emitChanged();
    return clamped;
  }

  /**
   * 运行时终态回写。陈旧写入（run/attempt 不匹配）被拒绝；
   * 成功完成后，顶层 Coordinator 任务的有界委托在此入队一个子任务。
   */
  async reportRunOutcome(input: ZaicodeJobRunOutcomeInput): Promise<ZaicodeJob | null> {
    await this.ensureRepoReady();
    if (input.outcome === "succeeded") {
      const unverified = await this.unverifiedRecoveredSuccess(input);
      if (unverified) input = { ...input, outcome: "failed", error: unverified };
    }
    if (input.outcome === "failed" && input.error && isZaicodeRecoverableRunError(input.error)) {
      const current = await this.deps.repo.get(input.jobId);
      if (current && isZaicodeQueueOwnedJob(current)) {
        const blocked = await this.deps.repo.markBlocked({
          jobId: input.jobId, runId: input.runId, attempt: input.attempt,
          error: ZAICODE_JOB_RECOVERABLE_PREFIX + input.error, now: this.now(),
        });
        if (this.runningHandles.get(input.jobId)?.runId === input.runId) this.runningHandles.delete(input.jobId);
        this.emitChanged();
        this.autoPumpAll();
        return blocked;
      }
    }
    const write = await this.deps.repo.markTerminal({
      jobId: input.jobId,
      runId: input.runId,
      attempt: input.attempt,
      status: mapTaskOutcomeToZaicodeJobStatus(input.outcome),
      resultSummary: input.resultSummary,
      error: input.error,
      now: this.now(),
    });
    if (write.stale) {
      this.log(
        `ZAICODE 队列忽略陈旧完成: job=${input.jobId} run=${input.runId} attempt=${input.attempt}`,
      );
    }
    if (!write.applied || !write.job) return write.job;
    this.runningHandles.delete(input.jobId);
    const job = write.job;
    if (job.status === "completed" && !job.parentJobId && job.delegation) {
      await this.delegateToChild(job);
    }
    if (job.parentJobId && isZaicodeJobTerminal(job.status)) {
      try {
        this.deps.onChildFinished?.(job);
      } catch (error) {
        this.log(`ZAICODE 子任务回执失败: child=${job.id}`, error);
      }
    }
    this.emitChanged();
    // 空出的并发位交给下一个排队任务 —— 可能是另一个 workspace 的队列。
    this.autoPumpAll();
    return job;
  }

  /**
   * P0 worker recovery: a run that follows a stopped one claims success in the worker's words
   * only. When the project has trusted gates, the host runs them before the success is
   * written; a failing gate makes it a recoverable unverified completion that climbs the same
   * ladder a crash does, so dependants are never released on it. Null: the success stands.
   */
  private async unverifiedRecoveredSuccess(input: ZaicodeJobRunOutcomeInput): Promise<string | null> {
    if (!this.deps.measureGates) return null;
    const current = await this.deps.repo.get(input.jobId);
    if (!current || current.status !== "running" || !isZaicodeQueueOwnedJob(current) || current.runId !== input.runId ||
        current.attempt !== input.attempt || !current.recovery?.failures.length) return null;
    const abort = new AbortController();
    let gates: ZaicodeGateResults | null;
    try {
      gates = await this.deps.measureGates(current.workspacePath, abort.signal);
    } catch (error) {
      this.log(`ZAICODE 队列: gates of ${current.workspacePath} could not verify ${current.id}`, error);
      return `${ZAICODE_UNVERIFIED_COMPLETION_PREFIX}the recovered run reported success but its trusted gates could not run`;
    }
    const required = new Set([...Object.keys(gates ?? {}), ...Object.keys(current.recovery.gates ?? {})]);
    const failing = [...required].filter((key) => gates?.[key] !== true);
    if (failing.length === 0) return null;
    const names = failing.map((key) => key.replace(/#[0-9a-f]{12}$/, "")).join(", ");
    return `${ZAICODE_UNVERIFIED_COMPLETION_PREFIX}the recovered run reported success but trusted gates fail: ${names}`;
  }

  async getDelegationPolicy(): Promise<ZaicodeDelegationPolicy> {
    await this.ensureRepoReady();
    return readZaicodeDelegationPolicy(this.deps.repo);
  }

  async setDelegationPolicy(policy: ZaicodeDelegationPolicy): Promise<ZaicodeDelegationPolicy> {
    await this.ensureRepoReady();
    return writeZaicodeDelegationPolicy(this.deps.repo, policy, this.now());
  }

  /** 运行时委托（T-10）：裁决与创建见 zaicodeJobDelegation.ts；runId 即令牌。 */
  async delegateFromRun(input: {
    parentJobId: string;
    runId: string;
    request: unknown;
  }): Promise<ZaicodeDelegationResult> {
    await this.ensureRepoReady();
    this.assertActive();
    return delegateZaicodeJobFromRun(
      {
        repo: this.deps.repo,
        getAgent: this.deps.getAgent,
        listAgents: this.deps.listAgents,
        createChild: (job, delegatingRunId, maxPerRun) =>
          this.createDelegatedChild(job, delegatingRunId, maxPerRun),
        pump: (workspaceKey) => this.pump(workspaceKey).then(() => undefined),
        now: () => this.now(),
      },
      input,
    );
  }

  /** 有界委托：创建一个子任务并经 pump 走真实队列/运行时路径；深度恒为 1。 */
  private async delegateToChild(parent: ZaicodeJob): Promise<void> {
    const delegation = parent.delegation;
    if (!delegation) return;
    try {
      await this.create({
        workspaceKey: parent.workspaceKey,
        workspacePath: parent.workspacePath,
        workspaceIdentity: parent.workspaceIdentity,
        agentId: delegation.targetAgentId,
        title: parent.title,
        instructions: delegation.instructions,
        priority: parent.priority,
        status: "queued",
        parentJobId: parent.id,
      });
      await this.pump(parent.workspaceKey);
    } catch (error) {
      this.log(`ZAICODE 委托子任务创建失败: parent=${parent.id}`, error);
    }
  }
}
