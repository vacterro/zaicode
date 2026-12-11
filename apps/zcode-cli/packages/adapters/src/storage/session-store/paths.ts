import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { maybeThrowStorageFsFault } from "../fs-fault-injection.js";

function readSettingSessionsStorageDir(settingPath: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(settingPath, "utf-8")) as { sessionsStorageDir?: unknown };
    const value = typeof raw?.sessionsStorageDir === "string" ? raw.sessionsStorageDir.trim() : "";
    if (!value || !isAbsolute(value)) return null;
    return value;
  } catch {
    return null;
  }
}

/**
 * The operator's persisted sessions folder, as the DESKTOP wrote it.
 *
 * T-682 / Handoff 31: check BOTH `.zaicode/v2/setting.json` and
 * `.zcode/v2/setting.json` so a process spawned without `ZCODE_SESSIONS_STORAGE_DIR`
 * finds the configured sessions directory regardless of which profile root wrote it.
 */
export function readPersistedSessionsStorageDir(homeDir: string = homedir()): string | null {
  return (
    readSettingSessionsStorageDir(join(homeDir, ".zaicode", "v2", "setting.json")) ??
    readSettingSessionsStorageDir(join(homeDir, ".zcode", "v2", "setting.json"))
  );
}

export function getDefaultSessionDbPath(
  env: Record<string, string | undefined> = process.env,
  options: { homeDir?: string; storedSessionsDir?: string | null } = {},
): string {
  const explicit = env.ZCODE_SESSION_DB_PATH?.trim() || env.ZCODE_SESSION_DB?.trim();
  if (explicit) return explicit;
  const sessionsDir = env.ZCODE_SESSIONS_STORAGE_DIR?.trim();
  if (sessionsDir) return join(sessionsDir, "db.sqlite");
  const stored =
    options.storedSessionsDir !== undefined
      ? options.storedSessionsDir?.trim() || null
      : readPersistedSessionsStorageDir(options.homeDir);
  if (stored) return join(stored, "db.sqlite");
  return join(options.homeDir ?? homedir(), ".zcode", "cli", "db", "db.sqlite");
}

function normalizePathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Handoff 31: enumerate existing secondary session `db.sqlite` files across
 * `.zaicode` / `.zcode` / configured `sessionsStorageDir` roots so cold session
 * recovery can inspect alternate roots read-only when the active DB misses a
 * known sessionId.
 */
export function listAlternateSessionDbPaths(
  primaryDbPath?: string | null,
  env: Record<string, string | undefined> = process.env,
  options: { homeDir?: string } = {},
): string[] {
  const home = options.homeDir ?? homedir();
  const candidates: string[] = [];
  const push = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    candidates.push(resolve(trimmed));
  };

  if (env.ZCODE_SESSIONS_STORAGE_DIR?.trim()) {
    push(join(env.ZCODE_SESSIONS_STORAGE_DIR.trim(), "db.sqlite"));
  }
  const zaicodeSettingDir = readSettingSessionsStorageDir(join(home, ".zaicode", "v2", "setting.json"));
  if (zaicodeSettingDir) push(join(zaicodeSettingDir, "db.sqlite"));
  const zcodeSettingDir = readSettingSessionsStorageDir(join(home, ".zcode", "v2", "setting.json"));
  if (zcodeSettingDir) push(join(zcodeSettingDir, "db.sqlite"));
  push(join(home, ".zaicode", "cli", "db", "db.sqlite"));
  push(join(home, ".zcode", "cli", "db", "db.sqlite"));

  const seen = new Set<string>();
  if (primaryDbPath?.trim()) {
    seen.add(normalizePathKey(primaryDbPath));
  }
  const existing: string[] = [];
  for (const candidate of candidates) {
    const key = normalizePathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    if (existsSync(candidate)) existing.push(candidate);
  }
  return existing;
}

export function ensureParentDir(filePath: string): void {
  const parent = dirname(filePath);
  if (!existsSync(parent)) {
    maybeThrowStorageFsFault({ operation: "mkdir", path: parent });
    mkdirSync(parent, { recursive: true });
  }
}
