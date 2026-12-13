/* path 规则集中维护：旧 task 快照与 provider 配置路径仍在这里收口。 */
import { existsSync, lstatSync } from "node:fs";
import { copyFile, cp, mkdir, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { basename, join, resolve, win32 } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
  isZaicodeProductMode,
} from "@zcode/shared";
import { resolveZaicodeSessionsDbPath } from "./zaicode/zaicodeStorageMigration.js";
export {
  migrateLegacyZcodeStorage,
  resolveZaicodeSessionsDbPath,
  resolveZaicodeSettingsFile,
  ZAICODE_MIGRATION_MARKER,
  type ZaicodeStorageMigrationResult,
  type ZaicodeStorageMigrationStatus,
} from "./zaicode/zaicodeStorageMigration.js";

let _dataBaseDir: string | null = null;
let _sessionsStorageDir: string | null = null;
let _inkwellDir: string | null = null;
export const ZCODE_WINDOWS_APP_INSTALL_DIR_ENV = "ZCODE_WINDOWS_APP_INSTALL_DIR";
export const ZCODE_SESSIONS_STORAGE_DIR_ENV = "ZCODE_SESSIONS_STORAGE_DIR";
export const ZCODE_SESSION_DB_PATH_ENV = "ZCODE_SESSION_DB_PATH";
/** Points agents at the scratch/temp root they may write into (the "inkwell"). */
export const ZCODE_INKWELL_DIR_ENV = "ZCODE_INKWELL_DIR";
const envDataBaseDir = process.env.ZCODE_DATA_BASE_DIR?.trim() || null;
const envSessionsStorageDir = process.env.ZCODE_SESSIONS_STORAGE_DIR?.trim() || null;
const defaultDataBaseDir = process.env.HOME?.trim() || homedir();
const nodeRequire = createRequire(import.meta.url);

interface DataBaseDirTargetValidationOptions {
  platform?: NodeJS.Platform | string;
  env?: Record<string, string | undefined>;
  appInstallDir?: string | null;
}

type DataBaseDirTargetValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: typeof DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE;
      forbiddenDir: string;
    };

/** Set the base directory for app data (replaces homedir() prefix). */
export function setDataBaseDir(dir: string | null): void {
  _dataBaseDir = dir?.trim() || null;
}

/** Set a custom directory for the SQLite sessions database (db.sqlite, -wal, -shm). */
export function setSessionsStorageDir(dir: string | null): void {
  _sessionsStorageDir = dir?.trim() || null;
}

/**
 * Set the agent inkwell: the scratch/temp root agents write disposable work
 * into. Empty means the default under the system temp directory.
 */
export function setInkwellDir(dir: string | null): void {
  _inkwellDir = dir?.trim() || null;
}

/**
 * The configured custom inkwell directory, or null when the default applies.
 * The environment is read per call: a host that exports its own value (or a
 * test that isolates one) must not be pinned to the value at module load.
 */
export function getInkwellDir(): string | null {
  if (_inkwellDir) return _inkwellDir;
  const fromEnv = process.env[ZCODE_INKWELL_DIR_ENV]?.trim();
  return fromEnv || null;
}

/**
 * The effective inkwell root. Default: `<system temp>/zcode-inkwell` on the
 * system drive, which keeps the setting optional while giving agents one
 * stable place to write. The sessions database is a separate setting and is
 * never derived from this path.
 */
export function resolveInkwellDir(): string {
  return getInkwellDir() ?? join(tmpdir(), "zcode-inkwell");
}

/** Get the configured custom sessions storage directory, or null when using the default ~/.zcode/cli/db location. */
export function getSessionsStorageDir(): string | null {
  if (_sessionsStorageDir) return _sessionsStorageDir;
  if (envSessionsStorageDir) return envSessionsStorageDir;
  return null;
}

/** Resolve the effective SQLite sessions database path. */
export function resolveSessionsDbPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const configuredDir = getSessionsStorageDir();
  if (configuredDir) return join(configuredDir, "db.sqlite");
  const explicitPath = env[ZCODE_SESSION_DB_PATH_ENV]?.trim() || env.ZCODE_SESSION_DB?.trim();
  if (explicitPath) return explicitPath;
  const envDir = env[ZCODE_SESSIONS_STORAGE_DIR_ENV]?.trim();
  if (envDir) return join(envDir, "db.sqlite");
  return resolveZaicodeSessionsDbPath(homedir(), isZaicodeProductMode());
}

/** Get the current base directory. Priority: setDataBaseDir() > env ZCODE_DATA_BASE_DIR > homedir(). */
export function getDataBaseDir(): string {
  if (_dataBaseDir) return _dataBaseDir;
  if (envDataBaseDir) return envDataBaseDir;
  // 服务实例会启动后台刷新任务；若每次调用都动态读取 HOME，
  // 测试或宿主切换环境变量后，旧实例可能把数据写到新实例目录。
  return defaultDataBaseDir;
}

/** {dataBaseDir}/.zaicode (in ZAICODE mode) or {dataBaseDir}/.zcode */
export function getZCodeDataRootDir(): string {
  const rootName = isZaicodeProductMode() ? ".zaicode" : ".zcode";
  return join(getDataBaseDir(), rootName);
}

/** 非项目对话共享的真实工作目录；默认 ~/.zcode/workspace/default。 */
export function getConversationWorkspaceDir(): string {
  return join(getZCodeDataRootDir(), "workspace", "default");
}

/** {dataBaseDir}/.zcode/v2 */
export function getAppConfigDir(): string {
  return join(getZCodeDataRootDir(), "v2");
}

function readEnvValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const direct = env[key]?.trim();
  if (direct) {
    return direct;
  }

  const lowerKey = key.toLowerCase();
  for (const [candidateKey, value] of Object.entries(env)) {
    if (candidateKey.toLowerCase() !== lowerKey) {
      continue;
    }
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  return undefined;
}

function normalizeWindowsComparablePath(pathValue: string): string | null {
  const trimmed = pathValue.trim();
  if (!trimmed) {
    return null;
  }

  const normalized = win32.normalize(trimmed).replace(/[\\/]+$/, "");
  if (!normalized) {
    return null;
  }

  return win32
    .resolve(normalized)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

function isWindowsPathEqualOrInside(pathValue: string, rootValue: string): boolean {
  const normalizedPath = normalizeWindowsComparablePath(pathValue);
  const normalizedRoot = normalizeWindowsComparablePath(rootValue);
  if (!normalizedPath || !normalizedRoot) {
    return false;
  }

  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}\\`);
}

function collectWindowsForbiddenAppInstallDirs(
  options: Required<Pick<DataBaseDirTargetValidationOptions, "env">> &
    Pick<DataBaseDirTargetValidationOptions, "appInstallDir">,
): string[] {
  const env = options.env;
  const programFiles = readEnvValue(env, "ProgramFiles");
  const programFilesX86 = readEnvValue(env, "ProgramFiles(x86)");
  const programW6432 = readEnvValue(env, "ProgramW6432");
  const localAppData = readEnvValue(env, "LOCALAPPDATA");
  const candidates = [
    options.appInstallDir,
    readEnvValue(env, ZCODE_WINDOWS_APP_INSTALL_DIR_ENV),
    programFiles ? win32.join(programFiles, "ZCode") : null,
    programFilesX86 ? win32.join(programFilesX86, "ZCode") : null,
    programW6432 ? win32.join(programW6432, "ZCode") : null,
    localAppData ? win32.join(localAppData, "Programs", "ZCode") : null,
  ];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const candidate of candidates) {
    const normalized =
      typeof candidate === "string" ? normalizeWindowsComparablePath(candidate) : null;
    if (!candidate || !normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(candidate);
  }

  return result;
}

export function validateDataBaseDirTarget(
  targetBaseDir: string,
  options: DataBaseDirTargetValidationOptions = {},
): DataBaseDirTargetValidationResult {
  if ((options.platform ?? process.platform) !== "win32") {
    return { ok: true };
  }

  for (const forbiddenDir of collectWindowsForbiddenAppInstallDirs({
    env: options.env ?? process.env,
    appInstallDir: options.appInstallDir ?? null,
  })) {
    if (isWindowsPathEqualOrInside(targetBaseDir, forbiddenDir)) {
      return {
        ok: false,
        code: DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
        forbiddenDir,
      };
    }
  }

  return { ok: true };
}

export function getExportLogStageDir(): string {
  return join(getZCodeDataRootDir(), "export-log-stage");
}

export function getExportLogDir(): string {
  return join(getZCodeDataRootDir(), "export-log");
}

export function getFeedbackRootDir(): string {
  return join(getZCodeDataRootDir(), "feedback");
}

export function getFeedbackAttachmentDir(): string {
  return join(getFeedbackRootDir(), "attachments");
}

export function getFeedbackLogArchiveDir(): string {
  return join(getFeedbackRootDir(), "logs");
}

export function getGitCheckpointIndexRootDir(): string {
  return join(getZCodeDataRootDir(), "git-checkpoint-index");
}

/** ~/.zcode/v2/tasks-index.sqlite */
export function getTasksIndexDatabasePath(): string {
  return join(getAppConfigDir(), "tasks-index.sqlite");
}

/** workspace 级身份键：远程优先使用 workspaceIdentity，本地回退 workspacePath。 */
function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

/** 与 ZCode session 持久化一致：使用 workspaceKey 的 SHA-256 前 12 位 */
export function getWorkspaceHash(workspacePath: string, workspaceIdentity?: string): string {
  return createHash("sha256")
    .update(getWorkspaceKey(workspacePath, workspaceIdentity))
    .digest("hex")
    .slice(0, 12);
}

/** ~/.zcode/v2/sessions/{workspaceHash} */
function getTaskSessionDir(workspacePath: string, workspaceIdentity?: string): string {
  return join(getAppConfigDir(), "sessions", getWorkspaceHash(workspacePath, workspaceIdentity));
}

/** ~/.zcode/v2/sessions/{workspaceHash}/{taskId}.json */
export function getLegacyTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.json`);
}

/** ~/.zcode/v2/sessions/{workspaceHash}/{taskId}.deleted.json */
export function getLegacyDeletedTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.deleted.json`);
}

/**
 * Copy the .zcode/v2 data directory from one base dir to another.
 * Excludes setting.json and its transient atomic-write siblings — bootstrap
 * state must only live at the default homedir location.
 */
export async function copyDataDirectory(oldBaseDir: string, newBaseDir: string): Promise<void> {
  const rootName =
    isZaicodeProductMode() && existsSync(join(oldBaseDir, ".zaicode", "v2"))
      ? ".zaicode"
      : ".zcode";
  const oldDir = join(oldBaseDir, rootName, "v2");
  const newDir = join(newBaseDir, rootName, "v2");
  await cp(oldDir, newDir, {
    recursive: true,
    force: false,
    filter: (source) => {
      const sourceName = basename(source);
      if (sourceName === "setting.json" || sourceName.startsWith("setting.json.")) {
        // setting.json.lock 和 setting.json.*.tmp 由原子写入短暂创建/删除，
        // 复制过程中扫描到已消失的 lock 会触发 ENOENT，并让数据目录迁移失败。
        // 这些文件都属于 bootstrap 写入中间态，不能迁移到新数据根。
        return false;
      }
      // Windows 非提权环境下 fs.cp 无法复制符号链接（EPERM）。
      // 跳过符号链接可避免 Windows 非提权环境下 fs.cp 报 EPERM。
      try {
        if (lstatSync(source).isSymbolicLink()) return false;
      } catch {
        // lstat 失败时放行，让 cp 自行处理
      }
      return true;
    },
  });
}

/**
 * Safely copy the SQLite sessions database into a custom target directory.
 * Never overwrites an existing db.sqlite at the destination so re-pointing to
 * a drive that already holds sessions preserves them intact.
 */
export async function copySessionsDatabase(
  sourceDbPath: string,
  targetDir: string,
): Promise<{ targetDbPath: string; copied: boolean; reusedExisting: boolean }> {
  const resolvedTargetDir = resolve(targetDir);
  await mkdir(resolvedTargetDir, { recursive: true });
  const targetDbPath = join(resolvedTargetDir, "db.sqlite");
  if (resolve(sourceDbPath) === resolve(targetDbPath)) {
    return { targetDbPath, copied: false, reusedExisting: existsSync(targetDbPath) };
  }
  if (existsSync(targetDbPath)) {
    return { targetDbPath, copied: false, reusedExisting: true };
  }
  if (!existsSync(sourceDbPath)) {
    return { targetDbPath, copied: false, reusedExisting: false };
  }

  const tempDbPath = `${targetDbPath}.migrating-${process.pid}-${Date.now()}`;
  let vacuumSucceeded = false;
  try {
    const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(sourceDbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000");
      const escaped = tempDbPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      vacuumSucceeded = true;
    } finally {
      db.close();
    }
  } catch {
    await rm(tempDbPath, { force: true }).catch(() => undefined);
  }

  if (vacuumSucceeded) {
    await rename(tempDbPath, targetDbPath);
    return { targetDbPath, copied: true, reusedExisting: false };
  }

  // Fallback when VACUUM INTO is unavailable: copy db.sqlite and any live WAL/SHM siblings.
  await copyFile(sourceDbPath, tempDbPath);
  await rename(tempDbPath, targetDbPath);
  for (const suffix of ["-wal", "-shm"] as const) {
    const srcSidecar = `${sourceDbPath}${suffix}`;
    if (existsSync(srcSidecar)) {
      await copyFile(srcSidecar, `${targetDbPath}${suffix}`);
    }
  }
  return { targetDbPath, copied: true, reusedExisting: false };
}
