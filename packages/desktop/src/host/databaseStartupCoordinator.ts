import { randomUUID } from "node:crypto";
import {
  classifyDatabaseStartupError,
  canRetryDatabaseStartup,
  databaseStartupErrorDetails,
  databaseMigrationFactsSchema,
  type DatabaseStartupState,
  type DatabaseMigrationFacts,
  type StartupDiskSummary,
} from "@zcode/shared";

type Report = (
  phase: DatabaseStartupState["phase"],
  databasePhase?: DatabaseStartupState["databasePhase"],
  details?: { databaseId: string; migration?: DatabaseMigrationFacts; finalDatabase?: boolean },
) => void;

/**
 * 自动恢复的边界。只决定「同一份已判定可重试的失败」能再试几次、隔多久；
 * 什么错误可重试仍由 `canRetryDatabaseStartup` 单独判定，这里不复制那份清单。
 */
export interface DatabaseStartupAutoRetry {
  /** 首次失败之后还能自动重试的总次数。耗尽后回到纯手动重试。 */
  maxAttempts: number;
  /** 第 n 次自动重试（从 1 开始）之前的等待毫秒数。 */
  delayMs: (attempt: number) => number;
}

/** 定时器可注入：生产用 setTimeout，测试用可控的假调度，避免用真实睡眠证明恢复。 */
export interface DatabaseStartupAutoRetryScheduler {
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
}

const DEFAULT_AUTO_RETRY: DatabaseStartupAutoRetry = {
  maxAttempts: 3,
  delayMs: (attempt) => Math.min(5_000, 750 * 2 ** (attempt - 1)),
};

/**
 * 每窗口一个启动所有者。失败由显式 retry 或**有界的**自动恢复推进，
 * 刷新和重复请求不重新执行 SQL。
 *
 * SRC-317:T-426：此前唯一的推进者是操作员控制消息，于是一次瞬时的、已被分类为
 * 可安全重试的失败（锁超时、I/O、磁盘满……）会把整个应用停在失败页，直到人来点
 * 重试 —— 这正是「普通可恢复故障不应要求人工诊断」。自动恢复复用同一个 retry
 * 路径（同样的状态重置、attemptId 轮换和 canRetryDatabaseStartup 判据），所以它
 * 不会凭空造出成功，也不会重试本不该重试的错误。
 */
export class DatabaseStartupCoordinator {
  private readonly baselines = new Map<string, string | null | undefined>();
  private readonly migrations = new Map<string, DatabaseMigrationFacts>();
  private readonly autoRetry: DatabaseStartupAutoRetry | null;
  private readonly scheduler: DatabaseStartupAutoRetryScheduler;
  private running = false;
  private started = false;
  private disposed = false;
  private autoAttempts = 0;
  private pendingAutoRetry: unknown = null;
  private state: DatabaseStartupState;
  constructor(
    private readonly options: {
      startupId?: string;
      prepare: (report: Report) => Promise<void>;
      publish: (state: DatabaseStartupState) => void;
      autoRetry?: DatabaseStartupAutoRetry | null;
      scheduler?: DatabaseStartupAutoRetryScheduler;
    },
  ) {
    this.autoRetry = options.autoRetry === undefined ? DEFAULT_AUTO_RETRY : options.autoRetry;
    this.scheduler = options.scheduler ?? {
      schedule: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return timer;
      },
      cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    const now = Date.now();
    this.state = {
      schemaVersion: 1,
      startupId: options.startupId ?? randomUUID(),
      attemptId: randomUUID(),
      sequence: 0,
      startedAt: now,
      updatedAt: now,
      phase: "starting",
      disk: [],
    };
  }
  get snapshot(): DatabaseStartupState {
    return structuredClone(this.state);
  }
  publish(): void {
    try {
      this.options.publish(this.snapshot);
    } catch {
      /* 通知故障不能改变数据库执行结果。 */
    }
  }
  /**
   * A preparation worker is alive but silent past its soft deadline. Visible,
   * not a failure: the next real report clears it.
   */
  markSlow(): void {
    if (!this.running || this.state.slowSince !== undefined) return;
    const now = Date.now();
    this.state = { ...this.state, slowSince: now, sequence: this.state.sequence + 1, updatedAt: now };
    this.publish();
  }
  updateDisk(disk: StartupDiskSummary[]): void {
    this.state = { ...this.state, disk, sequence: this.state.sequence + 1, updatedAt: Date.now() };
    this.publish();
  }
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.run();
  }
  async retry(attemptId: string): Promise<void> {
    // 先认身份再动状态：携带过期 attemptId 的迟到消息必须整体无效。若先取消排程
    // 再比对，一条陈旧消息就会取消掉仍有效的自动恢复，把应用留在失败页——那正是
    // 这条自动恢复路径要消除的「等人来救」。
    if (attemptId !== this.state.attemptId) return;
    this.cancelAutoRetry();
    await this.retryNow();
  }
  /** 操作员显式重试：无限次，只要 canRetryDatabaseStartup 仍允许。 */
  private async retryNow(): Promise<void> {
    if (this.running || this.disposed || !canRetryDatabaseStartup(this.state)) return;
    this.migrations.clear();
    this.baselines.clear();
    this.state = {
      ...this.state,
      migration: undefined,
      currentMigration: undefined,
      migrationBaselines: undefined,
      finalDatabase: undefined,
      slowSince: undefined,
      attemptId: randomUUID(),
      startedAt: Date.now(),
      phase: "starting",
      errorCode: undefined,
      sqliteCode: undefined,
      systemCode: undefined,
      migrationId: undefined,
      failedPhase: undefined,
      databasePhase: undefined,
      disk: [],
    };
    await this.run();
  }
  /**
   * 失败之后：能自动救就排一次有界重试，否则安静地留在手动重试。
   * 判据与手动路径完全相同，所以这里不会把不可重试的错误变成重试循环。
   */
  private scheduleAutoRetry(): void {
    if (this.disposed || !this.autoRetry || !canRetryDatabaseStartup(this.state)) return;
    // 预算耗尽：停止自动推进。失败状态已由 report("failed") 发布，手动重试和它的
    // 诊断 attemptId 都还在，所以这里什么都不用再做。
    if (this.autoAttempts >= this.autoRetry.maxAttempts) return;
    this.autoAttempts += 1;
    // 排程绑定「这一次失败」的 attemptId。手动重试或下一轮失败都会轮换它，所以一个
    // 已经被取代/取消的计时器（clearTimeout 收不回已派发的回调）在这里自然失效。
    const forAttemptId = this.state.attemptId;
    this.pendingAutoRetry = this.scheduler.schedule(() => {
      this.pendingAutoRetry = null;
      if (this.disposed || this.state.attemptId !== forAttemptId) return;
      void this.retryNow();
    }, this.autoRetry.delayMs(this.autoAttempts));
  }
  private cancelAutoRetry(): void {
    if (this.pendingAutoRetry !== null) {
      this.scheduler.cancel(this.pendingAutoRetry);
      this.pendingAutoRetry = null;
    }
  }
  /** 宿主退出：取消待执行的自动重试，不再发起新的 SQL。 */
  dispose(): void {
    this.disposed = true;
    this.cancelAutoRetry();
  }
  private async run(): Promise<void> {
    this.running = true;
    const report: Report = (phase, databasePhase, details) => {
      if (details) {
        // 仅首次可信锁内值可替换 unknown；后续无事实通知不能抹掉起点。
        if (
          !this.baselines.has(details.databaseId) ||
          this.baselines.get(details.databaseId) === undefined
        )
          this.baselines.set(details.databaseId, details.migration?.lastAppliedMigrationId);
      }
      if (details?.migration) {
        const previous = this.migrations.get(details.databaseId);
        const next = details.migration;
        // 预检可能发现待迁移、拿锁后却由别的执行者完成；需求不丢，执行/提交不虚增。
        const kind =
          previous?.kind === "upgrade" || next.kind === "upgrade"
            ? "upgrade"
            : previous?.kind === "initialize" || next.kind === "initialize"
              ? "initialize"
              : "none";
        this.migrations.set(details.databaseId, { ...next, kind });
      }
      const migration = this.migrations.size
        ? [...this.migrations.values()].reduce<DatabaseMigrationFacts>(
            (sum, facts) => ({
              kind:
                sum.kind === "upgrade" || facts.kind === "upgrade"
                  ? "upgrade"
                  : sum.kind === "initialize" || facts.kind === "initialize"
                    ? "initialize"
                    : "none",
              executedCount: sum.executedCount + facts.executedCount,
              committedCount: sum.committedCount + facts.committedCount,
            }),
            { kind: "none", executedCount: 0, committedCount: 0 },
          )
        : undefined;
      this.state = {
        ...this.state,
        phase,
        databasePhase,
        migration,
        // tasks-index 是固定内部 ID，会话库 ID 由 CLI 对真实路径哈希生成。
        migrationBaselines: [...this.baselines].map(([databaseId, lastAppliedMigrationId]) => ({
          databaseId,
          databaseKind: databaseId === "tasks-index" ? "tasks-index" : "session",
          lastAppliedMigrationId,
        })),
        currentMigration: details?.migration,
        finalDatabase: details?.finalDatabase,
        slowSince: undefined,
        sequence: this.state.sequence + 1,
        updatedAt: Date.now(),
      };
      this.publish();
    };
    report("starting");
    let failed = false;
    try {
      await this.options.prepare(report);
      report("ready");
      this.autoAttempts = 0;
    } catch (error) {
      failed = true;
      this.state = {
        ...this.state,
        failedPhase: this.state.phase,
        errorCode: classifyDatabaseStartupError(error),
        ...databaseStartupErrorDetails(error),
      };
      const update = (
        error as { migrationUpdate?: { databaseId?: unknown; migration?: unknown } } | null
      )?.migrationUpdate;
      const facts = databaseMigrationFactsSchema.safeParse(update?.migration);
      report(
        "failed",
        undefined,
        facts.success && typeof update?.databaseId === "string"
          ? { databaseId: update.databaseId, migration: facts.data }
          : undefined,
      );
    } finally {
      this.running = false;
      // 排在 running 清零之后：重试本身也要通过 running 守卫，否则会被自己挡掉。
      if (failed) this.scheduleAutoRetry();
    }
  }
}
