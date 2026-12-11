import type { DatabaseSync } from "node:sqlite";
import type {
  MessageId,
  MessagePart,
  MessageWithParts,
  SessionId,
} from "@zcode/contracts";
import { decodeMessageRow, decodePartRow } from "../codecs.js";
import type { MessageRow, PartRow } from "../rows.js";

const MESSAGE_ORDER = "sequence is null, sequence, time_created, rowid";
const MESSAGE_ORDER_DESC = "sequence is null desc, sequence desc, time_created desc, rowid desc";
const SQLITE_IN_CHUNK_SIZE = 400;

interface CutCursorRow {
  sequence: number | null;
  time_created: number;
  rowid: number;
}

function queryMessagesByIds(
  db: DatabaseSync,
  sessionID: SessionId,
  ids: readonly MessageId[],
): Map<string, MessageRow> {
  const byId = new Map<string, MessageRow>();
  if (ids.length === 0) return byId;
  const uniqueIds = [...new Set(ids)];
  for (let start = 0; start < uniqueIds.length; start += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(start, start + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`select * from message where session_id = ? and id in (${placeholders})`)
      .all(sessionID, ...chunk) as unknown as MessageRow[];
    for (const row of rows) {
      byId.set(row.id, row);
    }
  }
  return byId;
}

function queryPostCutRows(
  db: DatabaseSync,
  sessionID: SessionId,
  cut: CutCursorRow,
  limit?: number,
): MessageRow[] {
  const afterPredicate =
    cut.sequence === null
      ? "sequence is null and (time_created > ? or (time_created = ? and rowid > ?))"
      : "(sequence is null or sequence > ? or (sequence = ? and (time_created > ? or (time_created = ? and rowid > ?))))";
  const cursorArgs =
    cut.sequence === null
      ? [cut.time_created, cut.time_created, cut.rowid]
      : [cut.sequence, cut.sequence, cut.time_created, cut.time_created, cut.rowid];

  if (limit !== undefined) {
    const descRows = db
      .prepare(
        `
        select * from message
        where session_id = ? and ${afterPredicate}
        order by ${MESSAGE_ORDER_DESC}
        limit ?
        `,
      )
      .all(sessionID, ...cursorArgs, limit) as unknown as MessageRow[];
    return descRows.reverse();
  }

  return db
    .prepare(
      `
      select * from message
      where session_id = ? and ${afterPredicate}
      order by ${MESSAGE_ORDER}
      `,
    )
    .all(sessionID, ...cursorArgs) as unknown as MessageRow[];
}

function queryPartsForMessageIds(
  db: DatabaseSync,
  sessionID: SessionId,
  messageIds: readonly string[],
): Map<string, MessagePart[]> {
  const partsByMessage = new Map<string, MessagePart[]>();
  if (messageIds.length === 0) return partsByMessage;
  const uniqueIds = [...new Set(messageIds)];
  for (let start = 0; start < uniqueIds.length; start += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(start, start + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const partRows = db
      .prepare(
        `
        select * from part
        where session_id = ? and message_id in (${placeholders})
        order by message_id, sequence is null, sequence, time_created, id
        `,
      )
      .all(sessionID, ...chunk) as unknown as PartRow[];
    for (const row of partRows) {
      const part = decodePartRow(row);
      const list = partsByMessage.get(row.message_id) ?? [];
      list.push(part);
      partsByMessage.set(row.message_id, list);
    }
  }
  return partsByMessage;
}

/**
 * T-599: SQLite-level active-branch reader matching `selectActiveConversationBranch`
 * byte-for-byte without scanning or decoding dead historical rows/parts.
 */
export async function activeBranchMessages(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    branchCutAfterMessageID: MessageId;
    keptMessageIDs: readonly MessageId[];
    limit?: number;
  },
): Promise<MessageWithParts[]> {
  const limit = input.limit && input.limit > 0 ? Math.floor(input.limit) : undefined;
  const cutRow = db
    .prepare("select sequence, time_created, rowid from message where id = ? and session_id = ?")
    .get(input.branchCutAfterMessageID, input.sessionID) as unknown as CutCursorRow | undefined;

  const postCutRows = cutRow ? queryPostCutRows(db, input.sessionID, cutRow, limit) : [];

  let selectedRows: MessageRow[];
  if (limit !== undefined && postCutRows.length >= limit) {
    selectedRows = postCutRows.slice(-limit);
  } else {
    const keptById = queryMessagesByIds(db, input.sessionID, input.keptMessageIDs);
    const keptRows: MessageRow[] = [];
    for (const id of input.keptMessageIDs) {
      const row = keptById.get(id);
      if (row) keptRows.push(row);
    }
    const combined = postCutRows.length > 0 ? [...keptRows, ...postCutRows] : keptRows;
    selectedRows = limit !== undefined ? combined.slice(-limit) : combined;
  }

  if (selectedRows.length === 0) return [];
  const partsByMessage = queryPartsForMessageIds(
    db,
    input.sessionID,
    selectedRows.map((row) => row.id),
  );
  return selectedRows.map((row) => ({
    info: decodeMessageRow(row),
    parts: partsByMessage.get(row.id) ?? [],
  }));
}
