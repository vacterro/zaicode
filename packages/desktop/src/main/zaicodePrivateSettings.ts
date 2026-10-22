/**
 * ZAICODE private settings live in userData, never in tracked source.
 *
 * The old writer put the operator's snapshot into
 * `packages/ui/src/zaicode/zaicodeSettingsDefaults.json`, a tracked file that
 * electron-builder packaged. Every installer therefore carried the developer's
 * profile name, avatar and absolute workspace paths. This module replaces that
 * route:
 *
 *   userData/zaicode-private-settings.json   the operator's own document
 *   userData/zaicode-settings-snapshot.json  legacy location, migrated once
 *
 * Nothing here touches the repository, so a build can only ever ship the
 * neutral defaults that are checked in.
 */
import { app } from "electron";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateZaicodeSettingsSnapshotShape } from "./zaicodeSettingsSnapshotShape.js";

const PRIVATE_FILE = "zaicode-private-settings.json";
const LEGACY_FILE = "zaicode-settings-snapshot.json";
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

export interface ZaicodePrivateSettingsResult {
  ok: boolean;
  message: string;
  /** Retained in the IPC shape for compatibility; private saves never use a source path. */
  sourcePath: string | null;
  backupPath: string | null;
}

export function zaicodePrivateSettingsPath(): string {
  return join(app.getPath("userData"), PRIVATE_FILE);
}

function legacySnapshotPath(): string {
  return join(app.getPath("userData"), LEGACY_FILE);
}

function writeAtomic(target: string, content: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, target);
}

/**
 * Move a legacy snapshot into the private store once, keeping the original
 * bytes next to it. A malformed legacy document is left untouched so the
 * operator can still recover it by hand.
 */
export function migrateLegacySettingsSnapshot(): { migrated: boolean; detail: string } {
  const privatePath = zaicodePrivateSettingsPath();
  if (existsSync(privatePath)) return { migrated: false, detail: "private settings already present" };
  const legacyPath = legacySnapshotPath();
  if (!existsSync(legacyPath)) return { migrated: false, detail: "no legacy snapshot" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(legacyPath, "utf8"));
  } catch (error) {
    return {
      migrated: false,
      detail: `legacy snapshot unreadable, kept in place: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const shape = validateZaicodeSettingsSnapshotShape(parsed);
  if (!shape.ok) {
    return { migrated: false, detail: `legacy snapshot refused (${shape.reason}), kept in place` };
  }
  try {
    writeAtomic(privatePath, `${JSON.stringify(parsed, null, 2)}\n`);
    renameSync(legacyPath, `${legacyPath}.migrated-${Date.now()}`);
    return { migrated: true, detail: "legacy snapshot migrated to the private store" };
  } catch (error) {
    return {
      migrated: false,
      detail: `migration failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The private document as text, or null when this installation has none. */
export function readPrivateSettingsText(): string | null {
  try {
    const text = readFileSync(zaicodePrivateSettingsPath(), "utf8");
    return Buffer.byteLength(text, "utf8") > MAX_SNAPSHOT_BYTES ? null : text;
  } catch {
    return null;
  }
}

/** Save the operator's own settings. This is a PRIVATE_USER_BACKUP, never a build input. */
export function savePrivateZaicodeSettings(json: string): ZaicodePrivateSettingsResult {
  if (Buffer.byteLength(json, "utf8") > MAX_SNAPSHOT_BYTES) {
    return { ok: false, message: "Snapshot is larger than 4 MB.", sourcePath: null, backupPath: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, message: "Snapshot is not valid JSON.", sourcePath: null, backupPath: null };
  }
  const shape = validateZaicodeSettingsSnapshotShape(parsed);
  if (!shape.ok) {
    return { ok: false, message: shape.reason, sourcePath: null, backupPath: null };
  }
  const target = zaicodePrivateSettingsPath();
  try {
    writeAtomic(target, `${JSON.stringify(parsed, null, 2)}\n`);
  } catch (error) {
    return {
      ok: false,
      message: `Could not write ${target}: ${error instanceof Error ? error.message : String(error)}`,
      sourcePath: null,
      backupPath: null,
    };
  }
  return {
    ok: true,
    message: "Saved to this machine only. It is never copied into a build or an installer.",
    sourcePath: null,
    backupPath: target,
  };
}
