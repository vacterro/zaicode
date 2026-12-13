import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * T-816 (SRC-622 / SRC-623 §13): Idempotent, crash-safe `.zcode` -> `.zaicode` storage migration.
 *
 * Precedence & safety guarantees:
 *   1. `.zaicode` ALWAYS takes precedence over legacy `.zcode` when present.
 *   2. Fresh installations use `.zaicode` directly and never create `.zcode`.
 *   3. Migration copies into a staging directory (`.zaicode.migrating-<pid>-<rand>`),
 *      verifies file counts, writes `.migrated-from-zcode.json`, and atomically renames
 *      to `.zaicode` so a crash mid-copy never leaves a half-migrated `.zaicode` root.
 *   4. Stale `.zaicode.migrating-*` directories from an earlier crash are cleaned up
 *      before retrying.
 *   5. Legacy `.zcode` is preserved untouched for safe rollback; ZAICODE never silently
 *      recreates or writes back into `.zcode` once `.zaicode` exists.
 */

export const ZAICODE_MIGRATION_MARKER = ".migrated-from-zcode.json";
const STAGING_PREFIX = ".zaicode.migrating-";

export type ZaicodeStorageMigrationStatus =
  | "fresh_install"
  | "already_migrated"
  | "zaicode_present"
  | "migrated"
  | "failed";

export interface ZaicodeStorageMigrationResult {
  status: ZaicodeStorageMigrationStatus;
  targetDir: string;
  legacyDir: string;
  copiedFiles: number;
  cleanedStagingDirs: number;
  error?: string;
}

function countFilesRecursive(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      count += countFilesRecursive(full);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      count += 1;
    }
  }
  return count;
}

function cleanupStaleStagingDirs(baseDir: string): number {
  let cleaned = 0;
  try {
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(STAGING_PREFIX)) {
        try {
          rmSync(join(baseDir, entry.name), { recursive: true, force: true });
          cleaned += 1;
        } catch {
          // best effort
        }
      }
    }
  } catch {
    // baseDir may not exist yet
  }
  return cleaned;
}

/**
 * Resolve the settings file path with clear precedence:
 * `.zaicode/v2/setting.json` first in ZAICODE mode, falling back to legacy
 * `.zcode/v2/setting.json` only if `.zaicode/v2/setting.json` is absent and legacy exists.
 */
export function resolveZaicodeSettingsFile(homePath: string, zaicodeMode: boolean): string {
  const zaicodeFile = join(homePath, ".zaicode", "v2", "setting.json");
  const legacyFile = join(homePath, ".zcode", "v2", "setting.json");
  if (!zaicodeMode) return legacyFile;
  if (existsSync(zaicodeFile)) return zaicodeFile;
  if (existsSync(legacyFile)) return legacyFile;
  return zaicodeFile;
}

/**
 * Resolve the default CLI sessions DB path with clear precedence:
 * `.zaicode/cli/db/db.sqlite` in ZAICODE mode; falls back to legacy `.zcode/cli/db/db.sqlite`
 * only if an existing legacy DB is present and the `.zaicode` DB has not been created yet.
 */
export function resolveZaicodeSessionsDbPath(homePath: string, zaicodeMode: boolean): string {
  const zaicodeDb = join(homePath, ".zaicode", "cli", "db", "db.sqlite");
  const legacyDb = join(homePath, ".zcode", "cli", "db", "db.sqlite");
  if (!zaicodeMode) return legacyDb;
  if (existsSync(zaicodeDb)) return zaicodeDb;
  if (existsSync(legacyDb)) return legacyDb;
  return zaicodeDb;
}

export function migrateLegacyZcodeStorage(baseDir: string): ZaicodeStorageMigrationResult {
  const targetDir = join(baseDir, ".zaicode");
  const legacyDir = join(baseDir, ".zcode");
  const cleanedStagingDirs = cleanupStaleStagingDirs(baseDir);

  if (existsSync(targetDir)) {
    const hasMarker = existsSync(join(targetDir, ZAICODE_MIGRATION_MARKER));
    return {
      status: hasMarker ? "already_migrated" : "zaicode_present",
      targetDir,
      legacyDir,
      copiedFiles: 0,
      cleanedStagingDirs,
    };
  }

  if (!existsSync(legacyDir)) {
    return {
      status: "fresh_install",
      targetDir,
      legacyDir,
      copiedFiles: 0,
      cleanedStagingDirs,
    };
  }

  try {
    if (!statSync(legacyDir).isDirectory()) {
      return {
        status: "fresh_install",
        targetDir,
        legacyDir,
        copiedFiles: 0,
        cleanedStagingDirs,
      };
    }
  } catch {
    return {
      status: "fresh_install",
      targetDir,
      legacyDir,
      copiedFiles: 0,
      cleanedStagingDirs,
    };
  }

  const stagingDir = join(baseDir, `${STAGING_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    const sourceFiles = countFilesRecursive(legacyDir);
    cpSync(legacyDir, stagingDir, { recursive: true, errorOnExist: true });
    const copiedFiles = countFilesRecursive(stagingDir);
    if (sourceFiles > 0 && copiedFiles < sourceFiles) {
      throw new Error(`incomplete copy: expected at least ${sourceFiles} files, copied ${copiedFiles}`);
    }
    writeFileSync(
      join(stagingDir, ZAICODE_MIGRATION_MARKER),
      JSON.stringify(
        {
          schema: 1,
          migratedAt: new Date().toISOString(),
          sourceDir: legacyDir,
          copiedFiles,
          rollbackPreserved: true,
        },
        null,
        2,
      ),
      "utf8",
    );
    renameSync(stagingDir, targetDir);
    return {
      status: "migrated",
      targetDir,
      legacyDir,
      copiedFiles,
      cleanedStagingDirs,
    };
  } catch (error) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
    return {
      status: "failed",
      targetDir,
      legacyDir,
      copiedFiles: 0,
      cleanedStagingDirs,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
