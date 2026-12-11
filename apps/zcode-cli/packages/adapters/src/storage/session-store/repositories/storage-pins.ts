import { beginImmediateWithRetry } from "../sqlite-busy-retry.js";import type { DatabaseSync } from "node:sqlite";
import {
  zcodeStoragePinFactSchema, zcodeStoragePinTargetSchema, zcodeStoragePinUpdateSchema,
  type StoragePinState, type StoragePinTarget, type StoragePinUpdate,
} from "@zcode/shared";

const PIN_TYPE = "storage/pin";
const pinId = (sessionId: string) => `storage_pin:${sessionId}`;

export function readSessionPin(db: DatabaseSync, sessionId: string): StoragePinState {
  const rows = db.prepare(`SELECT id, session_id, type, data FROM session_entry
    WHERE id = ? OR (session_id = ? AND type = ?) LIMIT 2`)
    .all(pinId(sessionId), sessionId, PIN_TYPE) as Array<{
      id: string; session_id: string; type: string; data: string;
    }>;
  if (rows.length === 0) return { pinned: null, revision: 0 };
  const row = rows[0]!;
  if (rows.length !== 1 || row.id !== pinId(sessionId) || row.session_id !== sessionId || row.type !== PIN_TYPE) {
    throw new Error("session_pin_invalid_owner");
  }
  try { return zcodeStoragePinFactSchema.parse(JSON.parse(row.data)); }
  catch (cause) { throw new Error("session_pin_corrupt", { cause }); }
}

function assertTarget(db: DatabaseSync, target: StoragePinTarget): void {
  const session = db.prepare("SELECT workspace_id, path, directory FROM session WHERE id = ?")
    .get(target.sessionId) as { workspace_id: string | null; path: string | null; directory: string } | undefined;
  if (!session) throw new Error("session_pin_not_found");
  if ((session.workspace_id?.trim() || session.path || session.directory) !==
      (target.workspace.workspaceIdentity?.trim() || target.workspace.workspacePath)) {
    throw new Error("session_pin_workspace_mismatch");
  }
}

export function getSessionPin(db: DatabaseSync, input: StoragePinTarget): StoragePinState {
  const target = zcodeStoragePinTargetSchema.parse(input);
  db.exec("BEGIN;");
  try {
    assertTarget(db, target);
    const state = readSessionPin(db, target.sessionId);
    db.exec("COMMIT;");
    return state;
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch {}
    throw error;
  }
}

export function setSessionPin(db: DatabaseSync, input: StoragePinUpdate): StoragePinState {
  const update = zcodeStoragePinUpdateSchema.parse(input);
  beginImmediateWithRetry(db);
  try {
    assertTarget(db, update);
    const current = readSessionPin(db, update.sessionId);
    if (update.importLegacy && current.pinned !== null) {
      db.exec("COMMIT;");
      return current;
    }
    if (current.revision !== update.expectedRevision) throw new Error("session_pin_revision_conflict");
    const next = zcodeStoragePinFactSchema.parse({ pinned: update.pinned, revision: current.revision + 1 });
    const now = Date.now();
    db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data)
      VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET time_updated=excluded.time_updated, data=excluded.data`)
      .run(pinId(update.sessionId), update.sessionId, PIN_TYPE, now, now, JSON.stringify(next));
    db.exec("COMMIT;");
    return next;
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch {}
    throw error;
  }
}

// Only the creating transaction with trusted mint provenance may establish a negative fact.
export function initializeFreshSessionPin(db: DatabaseSync, sessionId: string, now: number): void {
  if (!db.isTransaction) throw new Error("session_pin_creation_transaction_required");
  if (readSessionPin(db, sessionId).pinned !== null) return;
  db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data) VALUES(?,?,?,?,?,?)`)
    .run(pinId(sessionId), sessionId, PIN_TYPE, now, now, JSON.stringify({ pinned: false, revision: 0 }));
}
