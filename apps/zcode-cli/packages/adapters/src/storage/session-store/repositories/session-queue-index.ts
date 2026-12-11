// T-649 §5/§6/§10: the eligibility index the Host delivery sweep enumerates.
// Kept out of session-inputs.ts (its own max-lines budget) because this query
// is a different question: which stored sessions may be activated unattended.
import type { DatabaseSync } from "node:sqlite";
import {
  SESSION_ENTRY_QUEUE_STATE,
  type ProjectId,
  type SessionId,
  type WorkspaceId,
} from "@zcode/contracts";

export interface SessionQueueWorkspaceFilter {
  projectID?: ProjectId;
  workspaceID?: WorkspaceId | null;
}

export interface AdmittedQueueSessionCandidate {
  sessionID: SessionId;
  /** T-653: the session's project, so the Host policy mirror can resolve it. */
  projectID?: ProjectId;
  /** Admitted rows across every lane: the ledger is the only durable queue fact. */
  itemCount: number;
  /** First admitted row by `admitted_sequence` (the projection's FIFO head). */
  headItemId?: string;
  /** Lane split for the diagnostic line; a guide/startNow replays per contract. */
  guideItemCount?: number;
  startNowItemCount?: number;
}

/**
 * The native replay contract (`replayAdmittedInput` in core) turns an admitted
 * row of ANY lane into the next ordinary turn, so every lane is a candidate.
 * The SQL is the eligibility boundary itself: an archived session is never an
 * unattended activation candidate, and a durable pause fact keeps ownership
 * with the paused entrypoint. Both cases preserve the admitted rows.
 */
export function listAdmittedQueueSessions(
  db: DatabaseSync,
  filter?: SessionQueueWorkspaceFilter,
): AdmittedQueueSessionCandidate[] {
  const conditions = [
    "i.status = 'admitted'",
    "s.time_archived is null",
    "(q.session_id is null or coalesce(case when json_valid(q.data) then json_extract(q.data, '$.autoDrain') end, 1) <> 0)",
  ];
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
      select i.session_id as session_id,
             s.project_id as project_id,
             count(*) as item_count,
             (select h.id from session_input h
               where h.session_id = i.session_id and h.status = 'admitted'
               order by h.admitted_sequence limit 1) as head_id,
             sum(case when i.delivery = 'guide' then 1 else 0 end) as guide_count,
             sum(case when i.delivery = 'startNow' then 1 else 0 end) as start_now_count
      from session_input i
      join session s on s.id = i.session_id
      left join session_entry q on q.session_id = i.session_id and q.type = ?
      where ${conditions.join("\n        and ")}
      group by i.session_id
      order by i.session_id
      `,
    )
    .all(...params) as unknown as {
    session_id: string;
    project_id: string | null;
    item_count: number;
    head_id: string | null;
    guide_count: number | null;
    start_now_count: number | null;
  }[];
  return rows.map((row) => ({
    sessionID: row.session_id as SessionId,
    ...(row.project_id ? { projectID: row.project_id as ProjectId } : {}),
    itemCount: row.item_count,
    ...(row.head_id ? { headItemId: row.head_id } : {}),
    ...(row.guide_count && row.guide_count > 0 ? { guideItemCount: row.guide_count } : {}),
    ...(row.start_now_count && row.start_now_count > 0
      ? { startNowItemCount: row.start_now_count }
      : {}),
  }));
}
