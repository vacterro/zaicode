import { createRequire } from "node:module";
import { resolve } from "node:path";
import { ZAICODE_AUDIT_WAVE_PRODUCER_ID } from "@zcode/shared";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

export interface DirectorPersistedTurn {
  turnId: string;
  at: number;
  outcome: "completed" | "failed";
  replyId: string | null;
  response: string | null;
  goal: string | null;
  operatorInput: boolean;
  goalBound: boolean;
  evidence: string[];
}

function workspacePathKey(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function readDirectorPersistedTurn(
  databasePath: string,
  target: { workspacePath: string; workspaceIdentity?: string; sessionId: string; since?: number },
): DirectorPersistedTurn | null {
  // 冷会话的运行时事件不在内存中。只读现有使用记录和消息，避免恢复工具运行时或自动排队。
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("BEGIN");
    const turn = db.prepare(`
      SELECT s.path, s.directory, s.workspace_id, u.turn_id, u.user_message_id,
             u.started_at, u.completed_at, u.status, u.cancelled_by_user,
             m.sequence AS input_sequence,
             json_extract(m.data, '$.metadata.inputProvenance.producerId') AS input_producer,
             json_extract(m.data, '$.metadata.inputProvenance.originalUserIntentId') AS original_intent,
             json_extract(m.data, '$.role') = 'user' AND (
               json_extract(m.data, '$.metadata.inputProvenance.origin') = 'real_user' OR
               json_extract(m.data, '$.semantics.origin') = 'real_user'
             ) AS operator_input
      FROM turn_usage u JOIN session s ON s.id = u.session_id
      LEFT JOIN message m ON m.session_id = u.session_id AND m.id = u.user_message_id
      WHERE s.id = ? AND s.parent_id IS NULL AND s.time_archived IS NULL
        AND s.task_type = 'interactive'
      ORDER BY u.started_at DESC, u.completed_at DESC, u.turn_id DESC LIMIT 1
    `).get(target.sessionId);
    if (!turn || typeof turn.turn_id !== "string" || typeof turn.started_at !== "number" ||
      typeof turn.completed_at !== "number" || turn.completed_at < (target.since ?? 0) ||
      typeof turn.status !== "string" || !["completed", "error", "cancelled"].includes(turn.status)) return null;
    if (turn.input_producer === ZAICODE_AUDIT_WAVE_PRODUCER_ID) return null;
    const paths = [turn.path, turn.directory];
    if (!paths.some((path) => typeof path === "string" &&
      workspacePathKey(path) === workspacePathKey(target.workspacePath))) return null;
    if (target.workspaceIdentity && turn.workspace_id !== target.workspaceIdentity) return null;

    const userMessageId = typeof turn.user_message_id === "string" ? turn.user_message_id : null;
    const reply = userMessageId ? db.prepare(`
      SELECT id FROM message
      WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'
        AND json_extract(data, '$.parentID') = ?
        AND json_extract(data, '$.finish') NOT IN ('tool-calls', 'tool_calls')
        AND EXISTS (
          SELECT 1 FROM part WHERE part.message_id = message.id AND json_extract(part.data, '$.type') = 'text'
        )
      ORDER BY sequence DESC LIMIT 1
    `).get(target.sessionId, userMessageId) : undefined;
    const readText = (messageId: string | null): string | null => {
      if (!messageId) return null;
      const parts = db.prepare(`
        SELECT json_extract(data, '$.text') AS text FROM part
        WHERE session_id = ? AND message_id = ? AND json_extract(data, '$.type') = 'text'
        ORDER BY sequence
      `).all(target.sessionId, messageId);
      return parts.map((part) => typeof part.text === "string" ? part.text : "").join("\n").trim() || null;
    };
    const tools = db.prepare(`
      SELECT tool_call_id, tool_name, status, exit_code FROM tool_usage
      WHERE session_id = ? AND turn_id = ? AND completed_at IS NOT NULL
      ORDER BY completed_at, id LIMIT 128
    `).all(target.sessionId, turn.turn_id);
    const goal = db.prepare(`
      SELECT target_id, objective FROM session_target
      WHERE session_id = ? AND time_created <= ? AND time_updated <= ?
      ORDER BY time_updated DESC, target_id LIMIT 1
    `).get(target.sessionId, turn.started_at, turn.started_at);
    const humanTask = typeof turn.original_intent === "string" && typeof turn.input_sequence === "number" ? db.prepare(`
      SELECT id FROM message
      WHERE session_id = ? AND sequence < ? AND json_extract(data, '$.role') = 'user' AND (
        json_extract(data, '$.metadata.inputProvenance.origin') = 'real_user' OR
        json_extract(data, '$.semantics.origin') = 'real_user'
      ) AND (
        id = ? OR json_extract(data, '$.metadata.inputIntent.sourceCommandId') = ?
      )
      ORDER BY sequence DESC LIMIT 1
    `).get(target.sessionId, turn.input_sequence, turn.original_intent, turn.original_intent) : undefined;
    const operatorInput = turn.operator_input === 1;
    const originatingTaskId = operatorInput ? userMessageId : typeof humanTask?.id === "string" ? humanTask.id : null;
    const replyId = typeof reply?.id === "string" ? reply.id : null;
    return {
      turnId: turn.turn_id,
      at: turn.completed_at,
      outcome: turn.status === "completed" && !turn.cancelled_by_user ? "completed" : "failed",
      replyId,
      response: readText(replyId),
      goal: readText(originatingTaskId) ?? (typeof goal?.objective === "string" ? goal.objective : null),
      operatorInput,
      goalBound: Boolean(originatingTaskId && readText(originatingTaskId)),
      evidence: [
        `persistedTurnUsage ${turn.status}`,
        ...(userMessageId ? [`executorInput ${userMessageId}`] : []),
        ...(typeof goal?.target_id === "string" ? [`executorTarget ${goal.target_id}`] : []),
        ...tools.map((tool) => `executorToolReceipt call=${tool.tool_call_id} tool=${tool.tool_name} status=${tool.status}` +
          (tool.exit_code === null ? "" : ` exitCode=${tool.exit_code}`)),
      ],
    };
  } finally {
    db.close();
  }
}
