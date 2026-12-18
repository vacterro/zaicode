import type { DatabaseSync } from "node:sqlite";
import { SESSION_ENTRY_FOREGROUND_TURN, type SessionId, type StoredForegroundTurn } from "@zcode/contracts";

export function saveForegroundTurn(db: DatabaseSync, turn: StoredForegroundTurn): void {
  const id = `${turn.sessionID}:foreground-turn`;
  if (turn.outcome) {
    db.prepare(`
      update session_entry
      set data = json_set(data, '$.outcome', ?), time_updated = ?
      where id = ? and json_extract(data, '$.turnId') = ?
        and json_extract(data, '$.outcome') is null
    `).run(turn.outcome, turn.at, id, turn.turnId);
    return;
  }
  const data = {
    turnId: turn.turnId,
    ...(turn.inputId ? { inputId: turn.inputId } : {}),
    ...(turn.executionId ? { executionId: turn.executionId } : {}),
    ...(turn.messageId ? { messageId: turn.messageId } : {}),
  };
  db.prepare(`
    insert into session_entry (id, session_id, type, time_created, time_updated, data)
    values (?, ?, ?, ?, ?, ?)
    on conflict(id) do update set data = excluded.data, time_updated = excluded.time_updated
    where json_extract(session_entry.data, '$.turnId') <> json_extract(excluded.data, '$.turnId')
      and excluded.time_updated >= session_entry.time_updated
  `).run(id, turn.sessionID, SESSION_ENTRY_FOREGROUND_TURN, turn.at, turn.at, JSON.stringify(data));
}

export function recordAppliedForegroundStop(
  db: DatabaseSync,
  sessionID: SessionId,
  executionId: string,
): void {
  db.prepare(`
    update session_entry
    set data = json_set(data, '$.operatorStopApplied', json('true'))
    where id = ? and json_extract(data, '$.executionId') = ?
      and json_extract(data, '$.outcome') is null
  `).run(`${sessionID}:foreground-turn`, executionId);
}

export function listForegroundTurns(
  db: DatabaseSync,
  sessionIDs: readonly SessionId[],
): StoredForegroundTurn[] {
  if (sessionIDs.length === 0) return [];
  const placeholders = sessionIDs.map(() => "?").join(", ");
  const entries = db.prepare(`
    select session_id, data, time_updated from session_entry
    where type = ? and session_id in (${placeholders})
  `).all(SESSION_ENTRY_FOREGROUND_TURN, ...sessionIDs) as {
    session_id: SessionId;
    data: string;
    time_updated: number;
  }[];
  const results: StoredForegroundTurn[] = entries.map((entry) => ({
    ...JSON.parse(entry.data),
    sessionID: entry.session_id,
    at: entry.time_updated,
  }));
  const authority = new Set(results.map((entry) => entry.sessionID));
  const legacySessionIDs = sessionIDs.filter((sessionID) => !authority.has(sessionID));
  if (legacySessionIDs.length === 0) return results;
  const legacyPlaceholders = legacySessionIDs.map(() => "?").join(", ");
  const legacyTurns = db.prepare(`
    select u.session_id, u.turn_id, u.user_message_id, u.status,
           coalesce(u.completed_at, u.started_at) as at
    from session s
    join turn_usage u on u.rowid = (
      select rowid from turn_usage where session_id = s.id
      order by started_at desc, rowid desc limit 1
    )
    where s.id in (${legacyPlaceholders})
  `).all(...legacySessionIDs) as {
    session_id: SessionId;
    turn_id: string;
    user_message_id: string | null;
    status: "running" | "completed" | "error" | "cancelled";
    at: number;
  }[];
  for (const turn of legacyTurns) {
    // Legacy usage marked every cancellation as user-initiated. Only the new
    // foreground record carries the actual cancellation origin.
    const outcome = turn.status === "completed" ? "completed"
      : turn.status === "error" ? "failed"
      : "interrupted";
    results.push({
      sessionID: turn.session_id,
      turnId: turn.turn_id,
      ...(turn.user_message_id ? { messageId: turn.user_message_id } : {}),
      outcome,
      ...(turn.status === "cancelled" ? { legacyCancellation: true } : {}),
      at: turn.at,
    });
  }
  return results;
}
