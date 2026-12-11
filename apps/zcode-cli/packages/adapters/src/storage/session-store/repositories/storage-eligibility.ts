import type { DatabaseSync } from "node:sqlite";
import { readSessionPin } from "./storage-pins.js";

export const RECOVERABLE_DWF_PREDICATE = `r.status IN ('pending', 'running')
  OR (r.status = 'cancelled' AND COALESCE(json_extract(r.failure_json, '$.stopReason'), 'user') <> 'superseded')
  OR (r.status = 'failed' AND json_extract(r.failure_json, '$.code') = 'Interrupted')`;

function eligibilityUnknown(predicate: string): { eligible: boolean; reason?: string } {
  return { eligible: false, reason: `eligibility_unknown_${predicate}` };
}

export function checkSessionCleanupEligibility(
  db: DatabaseSync,
  sessionId: string,
  beforeTime: number,
  options?: {
    activeSessionIds?: ReadonlySet<string>;
    pinnedSessionIds?: ReadonlySet<string>;
    checkedSessionIds?: Set<string>;
  },
): { eligible: boolean; reason?: string } {
  const checked = options?.checkedSessionIds ?? new Set<string>();
  if (checked.has(sessionId)) return { eligible: true };
  if (checked.size >= 500) return eligibilityUnknown("child_session_limit");
  checked.add(sessionId);
  // 1. In-memory active session check
  if (options?.activeSessionIds?.has(sessionId)) {
    return { eligible: false, reason: "session_active_in_host" };
  }

  // 2. Pinned/protected session check
  if (options?.pinnedSessionIds?.has(sessionId)) {
    return { eligible: false, reason: "session_pinned" };
  }

  // 3. Session existence and retention boundary
  let sessionRow: { id: string; time_updated: number; time_archived: number | null } | undefined;
  try {
    sessionRow = db.prepare("SELECT id, time_updated, time_archived FROM session WHERE id = ?")
      .get(sessionId) as typeof sessionRow;
  } catch {
    return eligibilityUnknown("session");
  }

  if (!sessionRow) {
    return { eligible: false, reason: "session_not_found" };
  }

  if (sessionRow.time_updated > beforeTime) {
    return { eligible: false, reason: "session_within_retention" };
  }
  try {
    const pin = readSessionPin(db, sessionId);
    // T-551: an ABSENT pin fact is not a pin. `readSessionPin` answers
    // `{ pinned: null }` when the session has no pin row at all, which used to be
    // read as "legacy unknown" and preserved the session on every pass: with
    // retention on, nothing was ever deleted and cleanup reported success with
    // zero deletions for ever. Modern sessions write an explicit
    // `{ pinned: false }` at creation (`initializeFreshSessionPin`); absence is a
    // session that predates the fact and was therefore never pinned through it.
    // Fail-closed still covers every case that carries a VALUE: a true pin keeps
    // the session, and a row that cannot be read throws out of readSessionPin and
    // becomes `eligibility_unknown_session_pin` below.
    if (pin.pinned === true) return { eligible: false, reason: "session_pinned" };
  } catch {
    return eligibilityUnknown("session_pin");
  }

  // 4. Active model requests (running)
  try {
    const modelRow = db
      .prepare("SELECT count(*) as count FROM model_usage WHERE session_id = ? AND status = 'running'")
      .get(sessionId) as { count: number } | undefined;
    if (modelRow && modelRow.count > 0) {
      return { eligible: false, reason: "model_request_running" };
    }
  } catch {
    return eligibilityUnknown("model_usage");
  }

  // 5. Active turns (running)
  try {
    const turnRow = db
      .prepare("SELECT count(*) as count FROM turn_usage WHERE session_id = ? AND status = 'running'")
      .get(sessionId) as { count: number } | undefined;
    if (turnRow && turnRow.count > 0) {
      return { eligible: false, reason: "turn_running" };
    }
  } catch {
    return eligibilityUnknown("turn_usage");
  }

  // 6. Active tool usages (running)
  try {
    const toolRow = db
      .prepare("SELECT count(*) as count FROM tool_usage WHERE session_id = ? AND status = 'running'")
      .get(sessionId) as { count: number } | undefined;
    if (toolRow && toolRow.count > 0) {
      return { eligible: false, reason: "tool_running" };
    }
  } catch {
    return eligibilityUnknown("tool_usage");
  }

  // 7. Admitted/queued inputs
  try {
    const inputRow = db
      .prepare("SELECT count(*) as count FROM session_input WHERE session_id = ? AND status = 'admitted'")
      .get(sessionId) as { count: number } | undefined;
    if (inputRow && inputRow.count > 0) {
      return { eligible: false, reason: "input_queued" };
    }
  } catch {
    return eligibilityUnknown("session_input");
  }

  // 8. Active or paused goals (recovery anchor)
  try {
    const targetRow = db
      .prepare("SELECT status FROM session_target WHERE session_id = ?")
      .get(sessionId) as { status: string } | undefined;
    if (targetRow && ["active", "paused", "budget_limited"].includes(targetRow.status)) {
      return { eligible: false, reason: "goal_active_or_paused" };
    }
  } catch {
    return eligibilityUnknown("session_target");
  }

  // 9. Active script workflow runs
  try {
    const wfRow = db
      .prepare(
        "SELECT count(*) as count FROM workflow_run WHERE parent_session_id = ? AND status IN ('pending', 'running', 'paused')",
      )
      .get(sessionId) as { count: number } | undefined;
    if (wfRow && wfRow.count > 0) {
      return { eligible: false, reason: "workflow_run_active" };
    }
  } catch {
    return eligibilityUnknown("workflow_run");
  }

  // 10. Active dynamic workflow runs
  try {
    const dwfRow = db
      .prepare(
        `SELECT count(*) as count FROM dwf_run r WHERE parent_session_id = ? AND (${RECOVERABLE_DWF_PREDICATE})`,
      )
      .get(sessionId) as { count: number } | undefined;
    if (dwfRow && dwfRow.count > 0) {
      return { eligible: false, reason: "dwf_run_active" };
    }
  } catch {
    return eligibilityUnknown("dwf_run");
  }

  try {
    if (db.prepare(`SELECT 1 FROM dwf_actor a JOIN dwf_run r ON r.id = a.run_id
      WHERE a.session_id = ? AND (${RECOVERABLE_DWF_PREDICATE}) LIMIT 1`).get(sessionId)) {
      return { eligible: false, reason: "dwf_actor_active" };
    }
  } catch {
    return eligibilityUnknown("dwf_actor");
  }
  try {
    if (db.prepare(`SELECT 1 FROM workflow_activity a JOIN workflow_run r ON r.id = a.run_id
      WHERE a.child_session_id = ? AND (a.status IN ('queued', 'running')
        OR r.status IN ('pending', 'running', 'paused')) LIMIT 1`).get(sessionId)) {
      return { eligible: false, reason: "workflow_activity_active" };
    }
  } catch {
    return eligibilityUnknown("workflow_activity");
  }
  try {
    if (db.prepare(`SELECT 1 FROM session_entry WHERE session_id = ?
      AND type = 'v4/shared_context_import' AND json_extract(data, '$.status') IN ('pending', 'reserved')
      LIMIT 1`).get(sessionId)) return { eligible: false, reason: "shared_context_pending" };
  } catch {
    return eligibilityUnknown("shared_context_import");
  }
  try {
    const childRows = db.prepare(`SELECT id FROM session WHERE parent_id = ?
      UNION SELECT s.id FROM session_task_link l JOIN session s ON s.id = l.child_session_id
        WHERE l.parent_session_id = ?
      UNION SELECT s.id FROM workflow_run r JOIN workflow_activity a ON a.run_id = r.id
        JOIN session s ON s.id = a.child_session_id WHERE r.parent_session_id = ?
      UNION SELECT s.id FROM dwf_run r JOIN dwf_actor a ON a.run_id = r.id
        JOIN session s ON s.id = a.session_id WHERE r.parent_session_id = ?
      LIMIT 501`).all(sessionId, sessionId, sessionId, sessionId) as Array<{ id: string }>;
    if (childRows.length > 500) return eligibilityUnknown("child_session_limit");
    for (const child of childRows) {
      const check = checkSessionCleanupEligibility(db, child.id, beforeTime, {
        ...options, checkedSessionIds: checked,
      });
      if (check.reason?.startsWith("eligibility_unknown_")) return check;
      if (!check.eligible) return { eligible: false, reason: "child_session_active" };
    }
  } catch {
    return eligibilityUnknown("child_session");
  }

  return { eligible: true };
}
