import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setDataBaseDir, setInkwellDir, setSessionsStorageDir } from "@zcode/services/node";

function resolveBootstrapSettingsFile(homePath: string = homedir()): string {
  return join(homePath, ".zcode", "v2", "setting.json");
}

function extractTrimmedStringField(
  rawValue: unknown,
  field: "dataBaseDir" | "sessionsStorageDir" | "inkwellDir",
): string | null {
  if (!rawValue || typeof rawValue !== "object") {
    return null;
  }

  const value = (rawValue as Record<string, unknown>)[field];
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readBootstrapSettingsFromDisk(
  settingsFile: string = resolveBootstrapSettingsFile(),
): { dataBaseDir: string | null; sessionsStorageDir: string | null; inkwellDir: string | null } {
  if (!existsSync(settingsFile)) {
    return { dataBaseDir: null, sessionsStorageDir: null, inkwellDir: null };
  }

  try {
    const raw = JSON.parse(readFileSync(settingsFile, "utf-8"));
    return {
      dataBaseDir: extractTrimmedStringField(raw, "dataBaseDir"),
      sessionsStorageDir: extractTrimmedStringField(raw, "sessionsStorageDir"),
      inkwellDir: extractTrimmedStringField(raw, "inkwellDir"),
    };
  } catch {
    return { dataBaseDir: null, sessionsStorageDir: null, inkwellDir: null };
  }
}

export function applyEarlyDataBaseDirBootstrap(): string | null {
  const { dataBaseDir, sessionsStorageDir, inkwellDir } = readBootstrapSettingsFromDisk();
  if (dataBaseDir) {
    // 启动早期就把 dataBaseDir 注入进来，避免 logger / crashReporter 先按默认 HOME 建目录，
    // 导致后续再切换到自定义目录时，日志和 crash dump 落在两套路径里。
    setDataBaseDir(dataBaseDir);
  }
  if (sessionsStorageDir) {
    // 会话 SQLite 存储路径同样在 Host 启动前注入，确保 startup 迁移与 Agent CLI 共用同一路径。
    setSessionsStorageDir(sessionsStorageDir);
  }
  if (inkwellDir) {
    // Agent scratch/temp root (T-675): injected before the Host starts so the
    // very first agent process already writes off the system drive.
    setInkwellDir(inkwellDir);
  }
  return dataBaseDir;
}
