// ============================================================
// SQLite session target helpers
// ============================================================

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { nextGoalPauseOrigin } from "@zcode/contracts";
import type { SessionId, SessionGoal, GoalStatus, GoalPauseOrigin } from "@zcode/contracts";

interface TargetRow {
  session_id: string;
  target_id: string;
  objective: string;
  summary_title: string | null;
  status: string;
  pause_origin?: string | null;
  token_budget: number | null;
  tokens_used: number;
  time_used_seconds: number;
  active_input_id: string | null;
  active_run_started_at: number | null;
  active_run_last_seen_at: number | null;
  time_created: number;
  time_updated: number;
}

export function readSessionTarget(
  db: DatabaseSync,
  input: { sessionID: SessionId },
): SessionGoal | null {
  const row = db
    .prepare("select * from session_target where session_id = ?")
    .get(input.sessionID) as TargetRow | undefined;
  return row ? decodeTargetRow(row) : null;
}

/**
 * T-538 (SRC-384): a caller that read "no goal yet" may only insert while the row
 * is still absent. Insert-if-absent is the durable half of that decision; when the
 * row appeared in between, this error refuses instead of overwriting the writer
 * that won (an operator-authored goal would otherwise be replaced by a delayed
 * automatic command that had already decided against an empty target).
 */
export class GoalExpectAbsentConflictError extends Error {
  readonly code = "goal_expect_absent_conflict";
  constructor(sessionID: SessionId) {
    super(`session target existed when this command expected it absent: ${sessionID}`);
    this.name = "GoalExpectAbsentConflictError";
  }
}

export function setSessionTarget(
  db: DatabaseSync,
  input: {
    objective: string;
    /**
     * T-538: explicit EXPECT_ABSENT. Present = insert only while no durable row
     * exists; a row that appeared between the caller's read and this write is a
     * refusal (`GoalExpectAbsentConflictError`), never a replace. Unset keeps the
     * unconditional replace/continue semantics a human decision and `createTarget`
     * rely on, and is mutually exclusive with `expectedTargetID` (a row cannot be
     * both expected absent and expected to carry a specific generation).
     */
    expectAbsent?: true;
    sessionID: SessionId;
    status: GoalStatus;
    tokenBudget?: number | null;
    /**
     * Compare-and-apply: the generation the caller read before deciding on this
     * write. Present = the write may only apply while the durable row still
     * carries exactly this `target_id`; absent keeps the unconditional
     * replace/continue semantics a fresh set and a `createTarget` need.
     *
     * This is the durable half of the Wave 1 terminal fence: `readTarget()`
     * followed by `setTarget()` used to mint a new generation with no row
     * condition, so an interleaved terminal/replacing write between the read
     * and the write was resurrected. A mismatch is a refusal -- the row is
     * returned byte-identical, never rewritten, and the caller compares the
     * returned `targetID` to learn it.
     */
    expectedTargetID?: string | null;
    expectedTargetStatus?: GoalStatus | null;
    expectedTargetUpdatedAt?: number | null;
  },
): SessionGoal {
  const now = Date.now();
  const targetID = createStorageTargetId();
  if (input.expectAbsent === true) {
    if (input.expectedTargetID !== undefined && input.expectedTargetID !== null) {
      throw new Error("expectAbsent and expectedTargetID are mutually exclusive");
    }
    const inserted = db
      .prepare(
        `
        insert or ignore into session_target (
          session_id, target_id, objective, summary_title, status, token_budget, tokens_used, time_used_seconds, time_created, time_updated
        ) values (?, ?, ?, null, ?, ?, 0, 0, ?, ?)
        `,
      )
      .run(
        input.sessionID,
        targetID,
        input.objective,
        input.status,
        input.tokenBudget ?? null,
        now,
        now,
      );
    if (inserted.changes === 0) throw new GoalExpectAbsentConflictError(input.sessionID);
    touchSessionForTarget(db, input.sessionID, now);
    return mustReadTarget(db, input.sessionID);
  }
  if (input.expectedTargetID !== undefined && input.expectedTargetID !== null) {
    // Fails closed: no `where` match, no write. Only the rows the caller already
    // proved are rewritten, and never with a silently new generation identity.
    const result = db
      .prepare(
        `
        update session_target
        set
          target_id = ?,
          objective = ?,
          summary_title = null,
          status = ?,
          token_budget = ?,
          tokens_used = 0,
          time_used_seconds = 0,
          active_input_id = null,
          active_run_started_at = null,
          active_run_last_seen_at = null,
          time_created = ?,
          time_updated = ?
        where session_id = ?
          and target_id = ?
          and (? is null or status = ?)
          and (? is null or time_updated = ?)
        `,
      )
      .run(
        targetID,
        input.objective,
        input.status,
        input.tokenBudget ?? null,
        now,
        now,
        input.sessionID,
        input.expectedTargetID,
        input.expectedTargetStatus ?? null,
        input.expectedTargetStatus ?? null,
        input.expectedTargetUpdatedAt ?? null,
        input.expectedTargetUpdatedAt ?? null,
      );
    if (result.changes === 0) {
      const current = readSessionTarget(db, { sessionID: input.sessionID });
      if (!current) throw new Error(`Session target not found after CAS refusal: ${input.sessionID}`);
      return current;
    }
    touchSessionForTarget(db, input.sessionID, now);
    return mustReadTarget(db, input.sessionID);
  }
  db.prepare(
    `
    insert into session_target (
      session_id, target_id, objective, summary_title, status, token_budget, tokens_used, time_used_seconds, time_created, time_updated
    ) values (?, ?, ?, null, ?, ?, 0, 0, ?, ?)
    on conflict(session_id) do update set
      target_id = excluded.target_id,
      objective = excluded.objective,
      summary_title = excluded.summary_title,
      status = excluded.status,
      token_budget = excluded.token_budget,
      tokens_used = excluded.tokens_used,
      time_used_seconds = excluded.time_used_seconds,
      active_input_id = null,
      active_run_started_at = null,
      active_run_last_seen_at = null,
      time_created = excluded.time_created,
      time_updated = excluded.time_updated
    `,
  ).run(
    input.sessionID,
    targetID,
    input.objective,
    input.status,
    input.tokenBudget ?? null,
    now,
    now,
  );
  touchSessionForTarget(db, input.sessionID, now);
  return mustReadTarget(db, input.sessionID);
}

export function cloneSessionTargetForFork(
  db: DatabaseSync,
  input: {
    source: SessionGoal;
    sessionID: SessionId;
    status: GoalStatus;
  },
): SessionGoal {
  const now = Date.now();
  const source = input.source;
  // fork 是 session state branch，不是新建 goal。必须保留 target_id 和
  // 原始 created time，让已复制的 goal-continuation / verifier metadata 能继续对齐。
  // active run 字段属于父 session 当前运行态，child 不能继承，否则会显示幽灵运行中。
  db.prepare(
    `
    insert into session_target (
      session_id,
      target_id,
      objective,
      summary_title,
      status,
      token_budget,
      tokens_used,
      time_used_seconds,
      active_input_id,
      active_run_started_at,
      active_run_last_seen_at,
      time_created,
      time_updated
    ) values (?, ?, ?, ?, ?, ?, ?, ?, null, null, null, ?, ?)
    on conflict(session_id) do update set
      target_id = excluded.target_id,
      objective = excluded.objective,
      summary_title = excluded.summary_title,
      status = excluded.status,
      token_budget = excluded.token_budget,
      tokens_used = excluded.tokens_used,
      time_used_seconds = excluded.time_used_seconds,
      active_input_id = null,
      active_run_started_at = null,
      active_run_last_seen_at = null,
      time_created = excluded.time_created,
      time_updated = excluded.time_updated
    `,
  ).run(
    input.sessionID,
    source.targetID,
    source.objective,
    source.summaryTitle,
    input.status,
    source.tokenBudget,
    source.tokensUsed,
    source.timeUsedSeconds,
    source.time.created,
    source.time.updated,
  );
  touchSessionForTarget(db, input.sessionID, now);
  return mustReadTarget(db, input.sessionID);
}

export function createSessionTarget(
  db: DatabaseSync,
  input: { objective: string; sessionID: SessionId; tokenBudget?: number | null },
): SessionGoal | null {
  const now = Date.now();
  const targetID = createStorageTargetId();
  db.prepare(
    `
    insert or ignore into session_target (
      session_id, target_id, objective, summary_title, status, token_budget, tokens_used, time_used_seconds, time_created, time_updated
    ) values (?, ?, ?, null, 'active', ?, 0, 0, ?, ?)
    `,
  ).run(input.sessionID, targetID, input.objective, input.tokenBudget ?? null, now, now);

  const target = readSessionTarget(db, { sessionID: input.sessionID });
  if (target?.targetID !== targetID) return null;
  touchSessionForTarget(db, input.sessionID, now);
  return target;
}

export function updateSessionTargetStatus(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    status: GoalStatus;
    pauseOrigin?: GoalPauseOrigin | null;
    expectedTargetID?: string;
    expectedTargetStatus?: GoalStatus;
    expectedTargetUpdatedAt?: number;
  },
): SessionGoal | null {
  const now = Date.now();
  // T-478：来源与状态必须同写，且用同一条判定规则（nextGoalPauseOrigin）——
  // 非 paused 清空来源，避免恢复后残留标记把下一次暂停误判成操作者停的。
  const current = readSessionTarget(db, { sessionID: input.sessionID });
  const pauseOrigin = nextGoalPauseOrigin({
    status: input.status,
    requested: input.pauseOrigin ?? null,
    existing: current?.pauseOrigin ?? null,
  });
  const result = db
    .prepare(
      `
      update session_target
      set status = ?, pause_origin = ?, time_updated = ?
      where session_id = ?
        and (? is null or target_id = ?)
        and (? is null or status = ?)
        and (? is null or time_updated = ?)
      `,
    )
    .run(
      input.status,
      pauseOrigin,
      now,
      input.sessionID,
      input.expectedTargetID ?? null,
      input.expectedTargetID ?? null,
      input.expectedTargetStatus ?? null,
      input.expectedTargetStatus ?? null,
      input.expectedTargetUpdatedAt ?? null,
      input.expectedTargetUpdatedAt ?? null,
    );
  if (result.changes === 0) return null;
  touchSessionForTarget(db, input.sessionID, now);
  return mustReadTarget(db, input.sessionID);
}

export function startSessionTargetRun(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    startedAtMs: number;
  },
): SessionGoal | null {
  const startedAt = Math.max(0, input.startedAtMs);
  // goal live 计时必须跟随 agent 运行边界落库，不能再由 UI 从 assistant
  // message timestamp 反推；恢复 snapshot 时该 timestamp 可能是旧轮次，导致切回后异常增长。
  const result = db
    .prepare(
      `
      update session_target
      set
        active_input_id = ?,
        active_run_started_at = ?,
        active_run_last_seen_at = ?,
        time_updated = max(time_updated, ?)
      where session_id = ?
        and target_id = ?
        and status = 'active'
      `,
    )
    .run(input.inputID, startedAt, startedAt, startedAt, input.sessionID, input.targetID);
  if (result.changes === 0) return readSessionTarget(db, { sessionID: input.sessionID });
  touchSessionForTarget(db, input.sessionID, startedAt);
  return mustReadTarget(db, input.sessionID);
}

export function heartbeatSessionTargetRun(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    seenAtMs: number;
  },
): SessionGoal | null {
  const seenAt = Math.max(0, input.seenAtMs);
  const result = db
    .prepare(
      `
      update session_target
      set
        active_run_last_seen_at = max(coalesce(active_run_last_seen_at, 0), ?),
        time_updated = max(time_updated, ?)
      where session_id = ?
        and target_id = ?
        and active_input_id = ?
        and active_run_started_at is not null
      `,
    )
    .run(seenAt, seenAt, input.sessionID, input.targetID, input.inputID);
  if (result.changes === 0) return readSessionTarget(db, { sessionID: input.sessionID });
  touchSessionForTarget(db, input.sessionID, seenAt);
  return mustReadTarget(db, input.sessionID);
}

export function finishSessionTargetRun(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    endedAtMs: number;
    status?: GoalStatus;
    /** T-478: who paused it, when `status` is paused. */
    pauseOrigin?: GoalPauseOrigin | null;
    tokensUsedDelta?: number;
  },
): SessionGoal | null {
  const current = readSessionTarget(db, { sessionID: input.sessionID });
  if (
    !current ||
    current.targetID !== input.targetID ||
    current.activeInputId !== input.inputID ||
    current.activeRunStartedAtMs == null
  ) {
    return current;
  }

  const endedAt = Math.max(0, input.endedAtMs);
  const tokenDelta = Math.max(0, input.tokensUsedDelta ?? 0);
  const timeDelta = elapsedSecondsBetween(current.activeRunStartedAtMs, endedAt);
  // T-478：状态与来源同写，与 updateSessionTargetStatus 用同一条判定规则。
  const pauseOrigin = nextGoalPauseOrigin({
    status: input.status ?? current.status,
    requested: input.pauseOrigin ?? null,
    existing: current.pauseOrigin ?? null,
  });
  const result = db
    .prepare(
      `
      update session_target
      set
        tokens_used = tokens_used + ?,
        time_used_seconds = time_used_seconds + ?,
        status = case
          when ? is not null then ?
          when status = 'active' and token_budget is not null and tokens_used + ? >= token_budget then 'budget_limited'
          else status
        end,
        pause_origin = ?,
        active_input_id = null,
        active_run_started_at = null,
        active_run_last_seen_at = null,
        time_updated = max(time_updated, ?)
      where session_id = ?
        and target_id = ?
        and active_input_id = ?
        and active_run_started_at = ?
      `,
    )
    .run(
      tokenDelta,
      timeDelta,
      input.status ?? null,
      input.status ?? null,
      tokenDelta,
      pauseOrigin,
      endedAt,
      input.sessionID,
      input.targetID,
      input.inputID,
      current.activeRunStartedAtMs,
    );
  if (result.changes === 0) return readSessionTarget(db, { sessionID: input.sessionID });
  touchSessionForTarget(db, input.sessionID, endedAt);
  return mustReadTarget(db, input.sessionID);
}

export function recoverInterruptedSessionTargetRun(
  db: DatabaseSync,
  input: { sessionID: SessionId },
): SessionGoal | null {
  const current = readSessionTarget(db, { sessionID: input.sessionID });
  if (!current || !current.activeInputId || current.activeRunStartedAtMs == null) {
    return current;
  }

  // 进程崩溃/退出后，active_run_started_at 只能说明上次没有正常收口。
  // 恢复时不能用 Date.now() 结算，否则 app 离线时间会被计入 goal 运行时长。
  const endedAt = current.activeRunLastSeenAtMs ?? current.activeRunStartedAtMs;
  const timeDelta = elapsedSecondsBetween(current.activeRunStartedAtMs, endedAt);
  const nextStatus: GoalStatus = current.status === "active" ? "paused" : current.status;
  // T-478：崩溃恢复是把目标停在一个系统原因上，不是操作者的决定。记 system，
  // 否则 UI 会把「进程没了」说成「你停了它，需要你授权」；同一条规则也保证
  // 若此前已是操作者停的（极少数：停的瞬间崩溃），不会被降级。
  const pauseOrigin = nextGoalPauseOrigin({
    status: nextStatus,
    requested: "system",
    existing: current.pauseOrigin ?? null,
  });
  const result = db
    .prepare(
      `
      update session_target
      set
        time_used_seconds = time_used_seconds + ?,
        status = ?,
        pause_origin = ?,
        active_input_id = null,
        active_run_started_at = null,
        active_run_last_seen_at = null,
        time_updated = max(time_updated, ?)
      where session_id = ?
        and target_id = ?
        and active_input_id = ?
        and active_run_started_at = ?
      `,
    )
    .run(
      timeDelta,
      nextStatus,
      pauseOrigin,
      endedAt,
      input.sessionID,
      current.targetID,
      current.activeInputId,
      current.activeRunStartedAtMs,
    );
  if (result.changes === 0) return readSessionTarget(db, { sessionID: input.sessionID });
  touchSessionForTarget(db, input.sessionID, endedAt);
  return mustReadTarget(db, input.sessionID);
}

export function accountSessionTargetUsage(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    targetID: string;
    tokensUsedDelta?: number;
    timeUsedSecondsDelta?: number;
  },
): SessionGoal | null {
  const now = Date.now();
  const tokenDelta = Math.max(0, input.tokensUsedDelta ?? 0);
  const timeDelta = Math.max(0, input.timeUsedSecondsDelta ?? 0);
  if (tokenDelta === 0 && timeDelta === 0) {
    return readSessionTarget(db, { sessionID: input.sessionID });
  }

  const result = db
    .prepare(
      `
      update session_target
      set
        tokens_used = tokens_used + ?,
        time_used_seconds = time_used_seconds + ?,
        status = case
          when status = 'active' and token_budget is not null and tokens_used + ? >= token_budget then 'budget_limited'
          else status
        end,
        time_updated = ?
      where session_id = ? and target_id = ?
      `,
    )
    .run(tokenDelta, timeDelta, tokenDelta, now, input.sessionID, input.targetID);
  if (result.changes === 0) return readSessionTarget(db, { sessionID: input.sessionID });
  touchSessionForTarget(db, input.sessionID, now);
  return mustReadTarget(db, input.sessionID);
}

export function updateSessionTargetSummaryTitle(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    targetID: string;
    summaryTitle: string;
  },
): SessionGoal | null {
  const now = Date.now();
  // goal 概要由异步 title sidecar 生成；用户可能在模型返回前 replace/clear goal。
  // 必须带 target_id 条件写回，避免旧 objective 的概要覆盖新目标。
  const result = db
    .prepare(
      `
      update session_target
      set summary_title = ?, time_updated = ?
      where session_id = ? and target_id = ?
      `,
    )
    .run(input.summaryTitle, now, input.sessionID, input.targetID);
  if (result.changes === 0) return readSessionTarget(db, { sessionID: input.sessionID });
  touchSessionForTarget(db, input.sessionID, now);
  return mustReadTarget(db, input.sessionID);
}

export function clearSessionTarget(db: DatabaseSync, input: { sessionID: SessionId }): boolean {
  const now = Date.now();
  const result = db.prepare("delete from session_target where session_id = ?").run(input.sessionID);
  if (result.changes === 0) return false;
  touchSessionForTarget(db, input.sessionID, now);
  return true;
}

function mustReadTarget(db: DatabaseSync, sessionID: SessionId): SessionGoal {
  const target = readSessionTarget(db, { sessionID });
  if (!target) {
    throw new Error(`Session target not found after write: ${sessionID}`);
  }
  return target;
}

function touchSessionForTarget(db: DatabaseSync, sessionID: SessionId, timeUpdated: number): void {
  db.prepare("update session set time_updated = max(time_updated, ?) where id = ?").run(
    timeUpdated,
    sessionID,
  );
}

function decodeTargetRow(row: TargetRow): SessionGoal {
  return {
    sessionID: row.session_id as SessionId,
    targetID: row.target_id,
    objective: row.objective,
    summaryTitle: row.summary_title,
    status: row.status as GoalStatus,
    // NULL（T-478 之前的行）解成缺席：上层不得据此宣称操作者停的。
    pauseOrigin: (row.pause_origin as GoalPauseOrigin | null | undefined) ?? null,
    tokenBudget: row.token_budget,
    tokensUsed: row.tokens_used,
    timeUsedSeconds: row.time_used_seconds,
    activeInputId: row.active_input_id,
    activeRunStartedAtMs: row.active_run_started_at,
    activeRunLastSeenAtMs: row.active_run_last_seen_at,
    time: {
      created: row.time_created,
      updated: row.time_updated,
    },
  };
}

function createStorageTargetId(): string {
  return `target_${Date.now().toString(36)}_${randomUUID()}`;
}

function elapsedSecondsBetween(startedAtMs: number, endedAtMs: number): number {
  return Math.max(0, Math.ceil((endedAtMs - startedAtMs) / 1000));
}
