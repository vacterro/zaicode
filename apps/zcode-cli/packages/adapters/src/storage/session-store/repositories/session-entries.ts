import type { DatabaseSync } from "node:sqlite";
import {
  SESSION_ENTRY_MODEL_SELECTION,
  SESSION_ENTRY_QUEUE_STATE,
  type ProjectId,
  type SessionEntryInfo,
  type SessionEntryType,
  type SessionId,
  type StoredSessionQueuePauseFact,
  type WorkspaceId,
} from "@zcode/contracts";
import { decodeSessionEntryRow } from "../codecs.js";
import { encodeJson } from "../json.js";
import type { SessionEntryRow } from "../rows.js";
import { touchSession } from "./sessions.js";

export function saveSessionEntry(db: DatabaseSync, input: SessionEntryInfo): void {
  const isModelSelection = input.type === SESSION_ENTRY_MODEL_SELECTION;
  // 旧版读取 data 的平铺身份；新版 port 仍传逻辑 Selection，包装只属于存储 adapter。
  // undefined 与既有 fork 的 null 都写成明确空值，防止重启重新导入旧字段。
  const encoded = encodeJson(
    isModelSelection ? { modelSelection: input.data ?? null } : input.data,
  );
  if (!encoded) {
    throw new Error("Session entry data must be JSON-serializable");
  }

  db.prepare(
    `
      insert into session_entry (id, session_id, type, time_created, time_updated, data)
      values (?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        session_id = excluded.session_id,
        type = excluded.type,
        time_updated = excluded.time_updated,
        data = case
          when ? and session_entry.type = excluded.type
            and session_entry.session_id = excluded.session_id
            and json_type(session_entry.data) = 'object'
          then json_set(session_entry.data, '$.modelSelection', json_extract(excluded.data, '$.modelSelection'))
          else excluded.data
        end
      `,
  ).run(
    input.id,
    input.sessionID,
    input.type,
    input.time.created,
    input.time.updated,
    encoded,
    Number(isModelSelection),
  );
  if (input.touchSession !== false) {
    touchSession(db, input.sessionID, input.time.updated);
  }
}

export function sessionEntries(
  db: DatabaseSync,
  input: { sessionID: SessionId; type?: SessionEntryType | string },
): SessionEntryInfo[] {
  const rows = input.type
    ? db
        .prepare(
          `
          select * from session_entry
          where session_id = ? and type = ?
          order by time_created, rowid
          `,
        )
        .all(input.sessionID, input.type)
    : db
        .prepare(
          `
          select * from session_entry
          where session_id = ?
          order by time_created, rowid
          `,
        )
        .all(input.sessionID);

  return (rows as unknown as SessionEntryRow[]).map(decodeSessionEntryRow);
}

/** ZAICODE T-493: session_entry 里 `v4/queue_state` 的暂停事实（batched，冷启动种子用）。 */
export function listSessionQueuePauses(
  db: DatabaseSync,
  input: { sessionIDs: readonly SessionId[] },
): StoredSessionQueuePauseFact[] {
  if (input.sessionIDs.length === 0) return [];
  const placeholders = input.sessionIDs.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `
      select session_id, data, time_updated from session_entry
      where type = ? and session_id in (${placeholders})
      `,
    )
    .all(SESSION_ENTRY_QUEUE_STATE, ...input.sessionIDs) as unknown as {
    session_id: string;
    data: string;
    time_updated: number;
  }[];
  const queued = db
    .prepare(
      `
      select session_id, id, count(*) as item_count, min(admitted_sequence) as head_sequence
      from session_input
      where status = 'admitted' and session_id in (${placeholders})
      group by session_id
      `,
    )
    .all(...input.sessionIDs) as unknown as {
    session_id: string;
    id: string;
    item_count: number;
  }[];
  const headBySession = new Map<string, { id: string; sequence: number }>();
  for (const row of db
    .prepare(
      `
      select session_id, id, admitted_sequence from session_input
      where status = 'admitted' and session_id in (${placeholders})
      order by session_id, admitted_sequence
      `,
    )
    .all(...input.sessionIDs) as unknown as {
    session_id: string;
    id: string;
    admitted_sequence: number;
  }[]) {
    if (!headBySession.has(row.session_id)) {
      headBySession.set(row.session_id, { id: row.id, sequence: row.admitted_sequence });
    }
  }
  const itemCountBySession = new Map(queued.map((row) => [row.session_id, row.item_count]));

  const facts: StoredSessionQueuePauseFact[] = [];
  for (const row of rows) {
    let data: unknown;
    try {
      data = JSON.parse(row.data) as unknown;
    } catch {
      continue;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const value = data as Record<string, unknown>;
    // 只回暂停事实：autoDrain=true 的正常队列不是恢复事实，和投影侧同一条规则。
    if (value.autoDrain !== false) continue;
    // 没有排队项就没有可恢复的队列；空队列只是历史暂停痕迹。
    const itemCount = itemCountBySession.get(row.session_id) ?? 0;
    if (itemCount === 0) continue;
    const head = headBySession.get(row.session_id);
    facts.push({
      sessionID: row.session_id as SessionId,
      autoDrain: false,
      itemCount,
      ...(head ? { headItemId: head.id } : {}),
      ...(typeof value.pauseReason === "string" ? { pauseReason: value.pauseReason } : {}),
      ...(typeof value.pauseOrigin === "string" ? { pauseOrigin: value.pauseOrigin } : {}),
      ...(typeof value.pauseReasonCode === "string" ? { pauseReasonCode: value.pauseReasonCode } : {}),
      ...(typeof row.time_updated === "number" ? { pausedAt: row.time_updated } : {}),
    });
  }
  return facts;
}

/**
 * T-649 §9: every durable paused queue with admitted input, without a capped
 * session list first. The queue_state row is the index: only sessions that ever
 * paused have one.
 *
 * §6: an archived session is not an unattended activation candidate. Excluding
 * it in SQL keeps the sweep from hydrating it every pass and keeps the queued
 * rows preserved — an explicit restore simply makes it visible again. One
 * joined query instead of three table scans: multiday sweeps run this often.
 */
export function listAllSessionQueuePauses(
  db: DatabaseSync,
  filter?: { projectID?: ProjectId; workspaceID?: WorkspaceId | null },
): StoredSessionQueuePauseFact[] {
  const conditions = ["e.type = ?", "s.time_archived is null"];
  const params: Array<string> = [SESSION_ENTRY_QUEUE_STATE];
  if (filter?.projectID) {
    conditions.push("s.project_id = ?");
    params.push(String(filter.projectID));
  }
  if (filter?.workspaceID !== undefined) {
    if (filter.workspaceID === null) {
      conditions.push("(s.workspace_id is null or s.workspace_id = '')");
    } else {
      conditions.push("s.workspace_id = ?");
      params.push(String(filter.workspaceID));
    }
  }
  const rows = db
    .prepare(
      `
      select e.session_id as session_id,
             s.project_id as project_id,
             e.data as data,
             e.time_updated as time_updated,
             q.item_count as item_count,
             h.id as head_id
      from session_entry e
      join session s on s.id = e.session_id
      join (
        select session_id, count(*) as item_count, min(admitted_sequence) as head_sequence
        from session_input
        where status = 'admitted'
        group by session_id
      ) q on q.session_id = e.session_id
      left join session_input h
        on h.session_id = e.session_id
       and h.status = 'admitted'
       and h.admitted_sequence = q.head_sequence
      where ${conditions.join(" and ")}
      `,
    )
    .all(...params) as unknown as {
    session_id: string;
    project_id: string | null;
    data: string;
    time_updated: number;
    item_count: number;
    head_id: string | null;
  }[];

  const facts: StoredSessionQueuePauseFact[] = [];
  for (const row of rows) {
    let data: unknown;
    try {
      data = JSON.parse(row.data) as unknown;
    } catch {
      continue;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const value = data as Record<string, unknown>;
    if (value.autoDrain !== false) continue;
    if (row.item_count === 0) continue;
    facts.push({
      sessionID: row.session_id as SessionId,
      ...(row.project_id ? { projectID: row.project_id as ProjectId } : {}),
      autoDrain: false,
      itemCount: row.item_count,
      ...(row.head_id ? { headItemId: row.head_id } : {}),
      ...(typeof value.pauseReason === "string" ? { pauseReason: value.pauseReason } : {}),
      ...(typeof value.pauseOrigin === "string" ? { pauseOrigin: value.pauseOrigin } : {}),
      ...(typeof value.pauseReasonCode === "string" ? { pauseReasonCode: value.pauseReasonCode } : {}),
      ...(typeof row.time_updated === "number" ? { pausedAt: row.time_updated } : {}),
    });
  }
  return facts;
}

/**
 * T-649 §8: durable compare-and-set for the queue authorization bit.
 *
 * `begin immediate` takes the write lock before the read, so no newer Stop,
 * Pause, head change or queue mutation can land between the fact check and the
 * write. A stale recovery decision becomes a no-op instead of overwriting a
 * newer operator decision.
 */
export function compareAndSetSessionQueueAutoDrain(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    expected: {
      pauseOrigin?: string;
      pauseReason?: string;
      pauseReasonCode?: string | null;
      headItemId?: string;
      pausedAt?: number;
    };
  },
): boolean {
  const normalizedCode = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  db.exec("begin immediate");
  try {
    const row = db
      .prepare(
        `
        select id, data, time_updated from session_entry
        where session_id = ? and type = ?
        `,
      )
      .get(input.sessionID, SESSION_ENTRY_QUEUE_STATE) as
      | { id: string; data: string; time_updated: number }
      | undefined;
    if (!row) {
      db.exec("rollback");
      return false;
    }
    let value: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.data) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        db.exec("rollback");
        return false;
      }
      value = parsed as Record<string, unknown>;
    } catch {
      db.exec("rollback");
      return false;
    }
    if (value.autoDrain !== false) {
      db.exec("rollback");
      return false;
    }
    const expected = input.expected;
    if (expected.pauseOrigin !== undefined && value.pauseOrigin !== expected.pauseOrigin) {
      db.exec("rollback");
      return false;
    }
    if (expected.pauseReason !== undefined && value.pauseReason !== expected.pauseReason) {
      db.exec("rollback");
      return false;
    }
    if (
      expected.pauseReasonCode !== undefined &&
      normalizedCode(value.pauseReasonCode) !== normalizedCode(expected.pauseReasonCode)
    ) {
      db.exec("rollback");
      return false;
    }
    if (expected.pausedAt !== undefined && row.time_updated !== expected.pausedAt) {
      db.exec("rollback");
      return false;
    }
    if (expected.headItemId !== undefined) {
      const head = db
        .prepare(
          `
          select id from session_input
          where session_id = ? and status = 'admitted'
          order by admitted_sequence
          limit 1
          `,
        )
        .get(input.sessionID) as { id: string } | undefined;
      if (!head || head.id !== expected.headItemId) {
        db.exec("rollback");
        return false;
      }
    }
    db.prepare(
      `
      update session_entry
      set data = ?, time_updated = ?
      where id = ?
      `,
    ).run(
      JSON.stringify({ ...value, autoDrain: true }),
      Date.now(),
      row.id,
    );
    db.exec("commit");
    return true;
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
}
