import { DatabaseSync } from "node:sqlite";
import { SqliteSessionMigrationError } from "./errors.js";
import { ensureParentDir } from "./paths.js";
import { maybeThrowStorageFsFault } from "../fs-fault-injection.js";

export function openSqliteDatabase(dbPath: string, startupLockTimeoutMs: number): DatabaseSync {
  try {
    ensureParentDir(dbPath);
    maybeThrowStorageFsFault({ operation: "sqliteOpen", path: dbPath });
    // 多个本地或远程 Agent 会共享同一个 session DB；timeout 必须在执行首条
    // PRAGMA 前生效，否则并发启动会在 migration prelude 直接抛 database is locked。
    return new DatabaseSync(dbPath, { timeout: startupLockTimeoutMs });
  } catch (error) {
    throw new SqliteSessionMigrationError(
      `Failed to open SQLite session database at ${dbPath}`,
      {
        cause: error,
        dbPath: dbPath,
        kind: "open_failed",
      },
    );
  }
}
