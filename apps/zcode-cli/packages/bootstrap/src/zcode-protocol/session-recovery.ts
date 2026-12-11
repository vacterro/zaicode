import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type {
  MessageInfo,
  MessagePart,
  ProjectId,
  SessionId,
  SessionInfo,
  SessionStorePort,
} from "@zcode/contracts";
import { createProjectId } from "@zcode/contracts";
import {
  getDefaultSessionDbPath,
  listAlternateSessionDbPaths,
  sessionTrashPath,
  SESSION_TRASH_SCHEMA,
} from "@zcode/adapters/storage";

/**
 * T-748 / MODE2-37 §4: what the recovery attempt actually established.
 *
 * `recovered: false` alone cannot distinguish "the host answered and the session
 * is genuinely gone" from "a lock, an access denial or a failed inspection
 * prevented an answer". Only CONFIRMED_MISSING may feed a silent fresh-chat
 * fallback; every other non-recovered value keeps the original identity and is
 * retried, because absence was never proven.
 */
export type SessionRecoveryOutcome =
  | "RECOVERED"
  | "CONFIRMED_MISSING"
  | "STORAGE_UNAVAILABLE"
  | "RECOVERY_FAILED"
  | "OWNERSHIP_UNRESOLVED"
  | "INTENTIONALLY_DELETED";

export interface SessionRecoveryResult {
  recovered: boolean;
  source: "orphan_messages" | "alternate_db" | "trash" | "none";
  /** The precise disposition; `recovered`/`source` remain for existing callers. */
  outcome: SessionRecoveryOutcome;
  session?: SessionInfo;
  sourceDbPath?: string;
  messageCount?: number;
  checkedDbPaths: string[];
}

function readSafeJson<T>(raw: unknown): T | null {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function deriveDirectoryFromMessages(
  messages: readonly { info: MessageInfo }[],
  fallbackDirectory: string,
): string {
  for (const msg of messages) {
    const info = msg.info as { path?: { cwd?: string; root?: string } };
    const candidate = info.path?.cwd?.trim() || info.path?.root?.trim();
    if (candidate) return candidate;
  }
  return fallbackDirectory;
}

function deriveTitleFromParts(parts: readonly MessagePart[], sessionId: string): string {
  for (const part of parts) {
    if (part.type === "text" && part.text.trim()) {
      return part.text.trim().slice(0, 80);
    }
  }
  return `Recovered ${sessionId.slice(0, 12)}`;
}

/** T-744 / SRC-558: the snapshot retention writes before deleting a session. */
interface SessionTrashPayload {
  schema: number;
  sessionId: string;
  deletedAt: number;
  reason: string;
  truncated: boolean;
  session: Record<string, unknown> | null;
  messages: Array<Record<string, unknown>>;
  parts: Array<Record<string, unknown>>;
}

type SessionTrashRead =
  | { status: "absent" }
  /** The snapshot exists but cannot be trusted; the bytes still exist on disk. */
  | { status: "invalid"; path: string }
  | { status: "payload"; path: string; payload: SessionTrashPayload };

function readSessionTrash(dbPath: string, sessionId: string): SessionTrashRead {
  const path = sessionTrashPath(dbPath, sessionId);
  if (!existsSync(path)) return { status: "absent" };
  try {
    const parsed = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return { status: "invalid", path };
    const payload = parsed as SessionTrashPayload;
    if (payload.schema !== SESSION_TRASH_SCHEMA || payload.sessionId !== sessionId) {
      return { status: "invalid", path };
    }
    if (!payload.session || typeof payload.session.id !== "string") {
      return { status: "invalid", path };
    }
    if (payload.session.id !== sessionId) return { status: "invalid", path };
    if (!Array.isArray(payload.messages) || !Array.isArray(payload.parts)) {
      return { status: "invalid", path };
    }
    return { status: "payload", path, payload };
  } catch {
    return { status: "invalid", path };
  }
}

function stringField(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Rebuild the session from the pre-delete snapshot, preserving its identity. */
async function restoreSessionFromTrash(input: {
  sessionStore: SessionStorePort;
  sessionId: SessionId;
  payload: SessionTrashPayload;
  trashDbPath: string;
  fallbackDirectory: string;
  checkedDbPaths: readonly string[];
  logger?: { info?(message: string, meta?: Record<string, unknown>): void };
}): Promise<SessionRecoveryResult> {
  const { sessionStore, sessionId, payload } = input;
  const row = payload.session as Record<string, unknown>;
  const directory =
    stringField(row, "directory") ?? stringField(row, "path") ?? input.fallbackDirectory;
  const projectID =
    (stringField(row, "project_id") as ProjectId | null) ?? createProjectId(directory);
  const messages: MessageInfo[] = [];
  for (const messageRow of payload.messages) {
    const info = readSafeJson<MessageInfo>(messageRow.data);
    if (info) messages.push({ ...info, id: String(messageRow.id), sessionID: sessionId } as MessageInfo);
  }
  const parts: MessagePart[] = [];
  for (const partRow of payload.parts) {
    const part = readSafeJson<MessagePart>(partRow.data);
    if (part) {
      parts.push({
        ...part,
        id: String(partRow.id),
        messageID: String(partRow.message_id),
        sessionID: sessionId,
      } as MessagePart);
    }
  }

  const created = await sessionStore.createSession({
    id: sessionId,
    projectID,
    slug: stringField(row, "slug") ?? String(sessionId),
    directory,
    path: stringField(row, "path") ?? directory,
    title: stringField(row, "title") ?? deriveTitleFromParts(parts, String(sessionId)),
    version: stringField(row, "version") ?? "1",
  });
  for (const message of messages) {
    await sessionStore.saveMessage({ ...message, sessionID: sessionId });
  }
  for (const part of parts) {
    await sessionStore.savePart({ ...part, sessionID: sessionId });
  }

  input.logger?.info?.("Recovered deleted session from pre-delete trash snapshot", {
    event: "zcode_protocol.v4.session_recovered_trash",
    sessionId,
    trashDbPath: input.trashDbPath,
    deletedAt: payload.deletedAt,
    reason: payload.reason,
    truncated: payload.truncated,
    messageCount: messages.length,
    partCount: parts.length,
  });
  return {
    recovered: true,
    source: "trash",
    outcome: "RECOVERED",
    session: created,
    sourceDbPath: input.trashDbPath,
    messageCount: messages.length,
    checkedDbPaths: [...input.checkedDbPaths],
  };
}

/**
 * Handoff 31: attempt non-destructive recovery of a persisted session when
 * `sessionStore.getSession(sessionId)` returns null:
 *   1. Orphan `message`/`part` rows in the primary DB -> reconstruct the missing
 *      `session` header row preserving the exact original `sessionId`.
 *   2. Read-only lookup across alternate storage roots (`.zaicode` / `.zcode` /
 *      configured `sessionsStorageDir`) -> copy `session`, `message`, and `part`
 *      rows non-destructively into the active store preserving identity.
 */
export async function tryRecoverMissingPersistedSession(input: {
  sessionStore: SessionStorePort;
  sessionId: SessionId;
  workspacePath?: string;
  alternateDbPaths?: readonly string[];
  logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn?(message: string, meta?: Record<string, unknown>): void };
}): Promise<SessionRecoveryResult> {
  const { sessionStore, sessionId, logger } = input;
  const fallbackDir = input.workspacePath?.trim() || process.cwd();

  // Absence may only be claimed after every applicable source was actually read.
  // Each flag names why that could not happen; none of them is data loss.
  let ownershipUnresolved = false;
  let storeUnavailable = false;
  let recoveryFailed = false;

  const storeWithStatus = sessionStore as SessionStorePort & {
    getStorageStatus?: () => Promise<{ dbPath?: string }>;
  };
  let primaryDbPath: string;
  try {
    if (typeof storeWithStatus.getStorageStatus !== "function") {
      // Without the active store's own file identity the trash scan and the
      // alternate-root list cannot be aimed at the authoritative database.
      ownershipUnresolved = true;
      primaryDbPath = getDefaultSessionDbPath();
    } else {
      const status = await storeWithStatus.getStorageStatus();
      const reported = status?.dbPath?.trim();
      if (!reported) {
        ownershipUnresolved = true;
        primaryDbPath = getDefaultSessionDbPath();
      } else {
        primaryDbPath = reported;
      }
    }
  } catch (error) {
    ownershipUnresolved = true;
    primaryDbPath = getDefaultSessionDbPath();
    logger?.warn?.("Active session store identity unavailable during recovery", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const candidates =
    input.alternateDbPaths !== undefined
      ? [...input.alternateDbPaths]
      : listAlternateSessionDbPaths(primaryDbPath);

  // 1. Pre-delete trash snapshot: the strongest source, because it was written
  // from the exact rows the hard delete is about to cascade away.
  for (const trashDbPath of [primaryDbPath, ...candidates]) {
    const snapshot = readSessionTrash(trashDbPath, String(sessionId));
    if (snapshot.status === "absent") continue;
    if (snapshot.status === "invalid") {
      // The file is there but cannot be trusted: that is failed recovery, never
      // proof the transcript is gone.
      recoveryFailed = true;
      logger?.warn?.("Session trash snapshot exists but is unreadable", {
        sessionId,
        trashDbPath: snapshot.path,
      });
      continue;
    }
    if (snapshot.payload.reason === "operator_delete" || snapshot.payload.reason === "clear_all") {
      // Explicit operator deletion is not a recoverable loss: do not resurrect
      // history the operator asked to remove.
      return {
        recovered: false,
        source: "none",
        outcome: "INTENTIONALLY_DELETED",
        checkedDbPaths: candidates,
      };
    }
    try {
      return await restoreSessionFromTrash({
        sessionStore,
        sessionId,
        payload: snapshot.payload,
        trashDbPath: trashDbPath,
        fallbackDirectory: fallbackDir,
        checkedDbPaths: candidates,
        logger,
      });
    } catch (error) {
      recoveryFailed = true;
      logger?.warn?.("Trash snapshot restore failed", {
        sessionId,
        trashDbPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 2. Check for orphan messages already in the primary store.
  try {
    const orphanMessages = await sessionStore.messages({ sessionID: sessionId });
    if (orphanMessages.length > 0) {
      const directory = deriveDirectoryFromMessages(orphanMessages, fallbackDir);
      const firstUser = orphanMessages.find((m) => m.info.role === "user") ?? orphanMessages[0]!;
      const title = deriveTitleFromParts(firstUser.parts, String(sessionId));
      const created = await sessionStore.createSession({
        id: sessionId,
        projectID: createProjectId(directory),
        slug: String(sessionId),
        directory,
        path: directory,
        title,
        version: "1",
      });
      logger?.info?.("Recovered session header from orphan messages in primary store", {
        event: "zcode_protocol.v4.session_recovered_orphan",
        sessionId,
        messageCount: orphanMessages.length,
      });
      return {
        recovered: true,
        source: "orphan_messages",
        outcome: "RECOVERED",
        session: created,
        messageCount: orphanMessages.length,
        checkedDbPaths: [],
      };
    }
  } catch (error) {
    // The primary store itself could not be read: a temporary storage condition,
    // not a missing session.
    storeUnavailable = true;
    logger?.warn?.("Orphan message check failed during session recovery", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // 3. Inspect alternate candidate DB roots read-only.

  for (const dbPath of candidates) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const tables = new Set(
        (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map(
          (row) => row.name,
        ),
      );
      if (!tables.has("session") && !tables.has("message")) continue;

      const sessionRow = tables.has("session")
        ? (db
            .prepare("select * from session where id = ?")
            .get(String(sessionId)) as Record<string, unknown> | undefined)
        : undefined;
      const messageRows = tables.has("message")
        ? (db
            .prepare("select * from message where session_id = ? order by time_created asc")
            .all(String(sessionId)) as { id: string; session_id: string; time_created: number; data: string }[])
        : [];
      const partRows = tables.has("part")
        ? (db
            .prepare("select * from part where session_id = ? order by time_created asc")
            .all(String(sessionId)) as { id: string; message_id: string; session_id: string; time_created: number; data: string }[])
        : [];

      if (!sessionRow && messageRows.length === 0) continue;

      const parsedMessages = messageRows
        .map((row) => {
          const parsed = readSafeJson<MessageInfo>(row.data);
          return parsed ? ({ ...parsed, id: row.id, sessionID: sessionId } as MessageInfo) : null;
        })
        .filter((info): info is MessageInfo => info !== null);
      const parsedParts = partRows
        .map((row) => {
          const parsed = readSafeJson<MessagePart>(row.data);
          return parsed
            ? ({ ...parsed, id: row.id, messageID: row.message_id, sessionID: sessionId } as MessagePart)
            : null;
        })
        .filter((part): part is MessagePart => part !== null);

      const directory =
        (typeof sessionRow?.directory === "string" && sessionRow.directory.trim()) ||
        (typeof sessionRow?.path === "string" && sessionRow.path.trim()) ||
        deriveDirectoryFromMessages(
          parsedMessages.map((info) => ({ info })),
          fallbackDir,
        );
      const projectID =
        typeof sessionRow?.project_id === "string" && sessionRow.project_id.trim()
          ? (sessionRow.project_id.trim() as ProjectId)
          : createProjectId(directory);
      const title =
        (typeof sessionRow?.title === "string" && sessionRow.title.trim()) ||
        deriveTitleFromParts(parsedParts, String(sessionId));

      const created = await sessionStore.createSession({
        id: sessionId,
        projectID,
        slug: typeof sessionRow?.slug === "string" && sessionRow.slug.trim() ? sessionRow.slug.trim() : String(sessionId),
        directory,
        path: typeof sessionRow?.path === "string" && sessionRow.path.trim() ? sessionRow.path.trim() : directory,
        title,
        version: typeof sessionRow?.version === "string" && sessionRow.version.trim() ? sessionRow.version.trim() : "1",
      });
      for (const message of parsedMessages) {
        await sessionStore.saveMessage({ ...message, sessionID: sessionId });
      }
      for (const part of parsedParts) {
        await sessionStore.savePart({ ...part, sessionID: sessionId });
      }

      logger?.info?.("Recovered persisted session from alternate storage root", {
        event: "zcode_protocol.v4.session_recovered_alternate_db",
        sessionId,
        sourceDbPath: dbPath,
        messageCount: parsedMessages.length,
        partCount: parsedParts.length,
      });
      return {
        recovered: true,
        source: "alternate_db",
        outcome: "RECOVERED",
        session: created,
        sourceDbPath: dbPath,
        messageCount: parsedMessages.length,
        checkedDbPaths: candidates,
      };
    } catch (error) {
      // An inaccessible or locked alternate root can still hold the session;
      // its silence is not evidence of absence.
      storeUnavailable = true;
      logger?.warn?.("Alternate session DB inspection failed", {
        sessionId,
        dbPath,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  const outcome: SessionRecoveryOutcome = recoveryFailed
    ? "RECOVERY_FAILED"
    : ownershipUnresolved
      ? "OWNERSHIP_UNRESOLVED"
      : storeUnavailable
        ? "STORAGE_UNAVAILABLE"
        : "CONFIRMED_MISSING";
  return {
    recovered: false,
    source: "none",
    outcome,
    checkedDbPaths: candidates,
  };
}
