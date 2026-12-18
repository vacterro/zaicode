import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

/** Reconcile an operator stop after the agent or host lost its terminal delivery. */
export function readZaicodePersistedRunStop(
  databasePath: string,
  sessionId: string,
  inputId: string,
): boolean {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return db.prepare(`
      SELECT 1 FROM session_entry
      WHERE session_id = ? AND type = 'runtime/foreground_turn'
        AND json_extract(data, '$.inputId') = ?
        AND (json_extract(data, '$.outcome') = 'stopped' OR
          (json_extract(data, '$.outcome') IS NULL AND json_extract(data, '$.operatorStopApplied') = true))
      LIMIT 1
    `).get(sessionId, inputId) !== undefined;
  } finally {
    db.close();
  }
}
