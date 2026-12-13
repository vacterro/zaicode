import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isZaicodeProductMode } from "@zcode/shared";
import {
  migrateLegacyZcodeStorage,
  resolveZaicodeSettingsFile,
  setDataBaseDir,
  setInkwellDir,
  setSessionsStorageDir,
} from "@zcode/services/node";

function resolveBootstrapSettingsFile(homePath: string = homedir()): string {
  return resolveZaicodeSettingsFile(homePath, isZaicodeProductMode());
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
  if (isZaicodeProductMode()) {
    migrateLegacyZcodeStorage(process.env.ZCODE_DATA_BASE_DIR?.trim() || homedir());
  }
  const { dataBaseDir, sessionsStorageDir, inkwellDir } = readBootstrapSettingsFromDisk();
  if (dataBaseDir) {
    setDataBaseDir(dataBaseDir);
  }
  if (sessionsStorageDir) {
    setSessionsStorageDir(sessionsStorageDir);
  }
  if (inkwellDir) {
    setInkwellDir(inkwellDir);
  }
  return dataBaseDir;
}
