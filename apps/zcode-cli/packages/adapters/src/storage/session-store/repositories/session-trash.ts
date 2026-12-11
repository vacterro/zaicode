import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";

/**
 * T-744 / SRC-558: a deleted session must remain recoverable.
 *
 * Retention hard-deletes `session` and ON DELETE CASCADE purges every message,
 * part and entry with it. After that pass no alternate root, orphan scan or WAL
 * replay can bring the transcript back -- the bytes are gone. The trash is the
 * only durable copy, so it is written BEFORE the delete and inside the same
 * transaction: if the snapshot cannot be written, the delete throws and rolls
 * back, leaving the session intact.
 */
export const SESSION_TRASH_DIR = "session-trash";
export const SESSION_TRASH_SCHEMA = 1;
/** Above this the snapshot keeps only the newest messages, truthfully flagged. */
export const SESSION_TRASH_MAX_BYTES = 128 * 1024 * 1024;
const SESSION_TRASH_TRUNCATED_MESSAGES = 200;
/** Recoverable window; older snapshots are pruned by the cleanup pass. */
export const SESSION_TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

interface TrashPayload {
  schema: number;
  sessionId: string;
  deletedAt: number;
  reason: string;
  truncated: boolean;
  session: Record<string, unknown> | null;
  messages: Array<Record<string, unknown>>;
  parts: Array<Record<string, unknown>>;
}

function currentDatabaseFile(db: DatabaseSync): string | null {
  try {
    const rows = db.prepare("PRAGMA database_list").all() as Array<{ name?: unknown; file?: unknown }>;
    const main = rows.find((row) => row.name === "main");
    const file = typeof main?.file === "string" ? main.file.trim() : "";
    return file.length > 0 ? resolve(file) : null;
  } catch {
    return null;
  }
}

export function sessionTrashPath(dbPath: string, sessionId: string): string {
  return join(dirname(resolve(dbPath)), SESSION_TRASH_DIR, `${sessionId}.json.gz`);
}

function readRows(
  db: DatabaseSync,
  sql: string,
  sessionId: string,
): Array<Record<string, unknown>> {
  return db.prepare(sql).all(sessionId) as Array<Record<string, unknown>>;
}

/**
 * Snapshot the session's durable history next to the database. Returns the
 * written path, or null when the database has no file identity (in-memory).
 */
export function writeSessionTrash(
  db: DatabaseSync,
  sessionId: string,
  options?: { deletedAt?: number; reason?: string },
): string | null {
  const dbPath = currentDatabaseFile(db);
  if (dbPath === null) return null;

  const sessionRow =
    (db.prepare("SELECT * FROM session WHERE id = ?").get(sessionId) as
      | Record<string, unknown>
      | undefined) ?? null;
  const messages = readRows(db, "SELECT * FROM message WHERE session_id = ? ORDER BY sequence ASC", sessionId);
  const parts = readRows(db, "SELECT * FROM part WHERE session_id = ? ORDER BY sequence ASC", sessionId);

  const base = {
    schema: SESSION_TRASH_SCHEMA,
    sessionId,
    deletedAt: options?.deletedAt ?? Date.now(),
    reason: options?.reason ?? "session_deleted",
    session: sessionRow,
  };
  let payload: TrashPayload = { ...base, truncated: false, messages, parts };
  let json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") > SESSION_TRASH_MAX_BYTES) {
    const keptMessages = messages.slice(-SESSION_TRASH_TRUNCATED_MESSAGES);
    const keptIds = new Set(keptMessages.map((message) => String(message.id)));
    payload = {
      ...base,
      truncated: true,
      messages: keptMessages,
      parts: parts.filter((part) => keptIds.has(String(part.message_id))),
    };
    json = JSON.stringify(payload);
  }

  const target = sessionTrashPath(dbPath, sessionId);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, gzipSync(Buffer.from(json, "utf8"), { level: 1 }));
  return target;
}

/**
 * T-744: bound the recovery window. The trash is a recovery aid, not a second
 * archive; snapshots older than the window are pruned on a cleanup pass.
 */
export function purgeSessionTrash(
  db: DatabaseSync,
  options?: { olderThanMs?: number; now?: number },
): number {
  const dbPath = currentDatabaseFile(db);
  if (dbPath === null) return 0;
  const directory = join(dirname(dbPath), SESSION_TRASH_DIR);
  const cutoff = (options?.now ?? Date.now()) - (options?.olderThanMs ?? SESSION_TRASH_RETENTION_MS);
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith(".json.gz")) continue;
    const path = join(directory, name);
    try {
      if (statSync(path).mtimeMs < cutoff) {
        unlinkSync(path);
        removed += 1;
      }
    } catch {
      // A concurrent prune or a vanished file is not a cleanup failure.
    }
  }
  return removed;
}
