import { constants as fsConstants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  copySessionsDatabase,
  resolveSessionsDbPath,
  validateDataBaseDirTarget,
} from "../paths.js";

/**
 * Validate and optionally migrate the SQLite sessions database directory
 * before persisting `sessionsStorageDir` to bootstrap setting.json.
 */
export async function prepareSessionsStorageDirUpdate(
  newDir: string | undefined,
  options: { copyExisting?: boolean; log?: (...args: unknown[]) => void } = {},
): Promise<{
  trimmed: string;
  targetDbPath: string;
  copied: boolean;
  reusedExisting: boolean;
}> {
  const trimmed = newDir?.trim() ?? "";
  if (trimmed) {
    if (!isAbsolute(trimmed)) {
      throw new Error("Sessions storage directory must be an absolute path.");
    }
    const validation = validateDataBaseDirTarget(trimmed);
    if (!validation.ok) {
      const error = new Error(`${validation.code}: ${validation.forbiddenDir}`);
      (error as Error & { code: string }).code = validation.code;
      throw error;
    }
    await mkdir(trimmed, { recursive: true });
    await access(trimmed, fsConstants.W_OK);
  }

  const currentDbPath = resolveSessionsDbPath();
  const defaultDir = join(homedir(), ".zcode", "cli", "db");
  const targetDir = trimmed ? resolve(trimmed) : defaultDir;
  const targetDbPath = join(targetDir, "db.sqlite");

  let copied = false;
  let reusedExisting = false;
  if (options.copyExisting !== false && resolve(currentDbPath) !== resolve(targetDbPath)) {
    options.log?.("copying sessions database from", currentDbPath, "to", targetDir);
    const result = await copySessionsDatabase(currentDbPath, targetDir);
    copied = result.copied;
    reusedExisting = result.reusedExisting;
    options.log?.("sessions database migration result:", result);
  }

  return { trimmed, targetDbPath, copied, reusedExisting };
}
