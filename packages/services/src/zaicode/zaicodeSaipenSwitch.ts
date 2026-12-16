import { existsSync, readFileSync, statSync } from "node:fs";
import {
  isLegacySaipenProject,
  saipenRebirthGoverns,
  saipenStoreProbeFromExists,
  type SaipenStoreOptions,
} from "@zcode/shared/node";
import {
  isZaicodeSaipenOn,
  normalizeZaicodeSaipenSwitch,
  ZAICODE_SAIPEN_SWITCH_DEFAULT,
  type ZaicodeSaipenSwitch,
} from "@zcode/shared";

/**
 * T-815: the Host side of the SAIPEN switch. Electron main writes the operator's
 * choice into one file; every Host gate that used to ask "is there a
 * `.saipen/`?" asks here instead, so a switched-off project is treated exactly
 * like one that never had SAIPEN. Without a reader everything is on.
 */
type SwitchReader = () => ZaicodeSaipenSwitch;

let readSwitch: SwitchReader = () => ZAICODE_SAIPEN_SWITCH_DEFAULT;

export function setZaicodeSaipenSwitchReader(reader: SwitchReader | null): void {
  readSwitch = reader ?? (() => ZAICODE_SAIPEN_SWITCH_DEFAULT);
}

export function zaicodeSaipenSwitchNow(): ZaicodeSaipenSwitch {
  return readSwitch();
}

function storeOptions(exists: (path: string) => boolean): SaipenStoreOptions {
  return exists === existsSync ? {} : { probe: saipenStoreProbeFromExists(exists) };
}

/**
 * The retired SAIPEN 8.x layer may serve this project: its own `.saipen/` is
 * unmarked 8.x memory, no SAIPEN 0.x store governs it (SAIPEN's Discover
 * table, `@zcode/shared/node` saipenStore) and the operator has not switched
 * SAIPEN off. A marked `.saipen/` is a SAIPEN 0.x store, never 8.x memory.
 */
export function projectHasSaipen(
  workspacePath: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return (
    isZaicodeSaipenOn(readSwitch(), { workspaceKey: workspacePath }) &&
    isLegacySaipenProject(workspacePath, storeOptions(exists))
  );
}

/**
 * SAIPEN 0.x governs this project: the nearest store at or above it is a
 * SAIPEN 0.x store (`.saipen/` marked `saipen-rebirth 1`, or `.saipen0/`) and
 * the operator has not switched SAIPEN off. 0.x wins over an 8.x `.saipen/`.
 */
export function projectHasSaipen0(
  workspacePath: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return (
    isZaicodeSaipenOn(readSwitch(), { workspaceKey: workspacePath }) &&
    saipenRebirthGoverns(workspacePath, storeOptions(exists))
  );
}

/** Reads the file again only when it changed: the gates ask often. */
export function createZaicodeSaipenSwitchFileReader(path: string): SwitchReader {
  let stamp = "";
  let current = ZAICODE_SAIPEN_SWITCH_DEFAULT;
  return () => {
    try {
      const info = statSync(path);
      const next = `${info.size}:${info.mtimeMs}`;
      if (next !== stamp) {
        current = normalizeZaicodeSaipenSwitch(JSON.parse(readFileSync(path, "utf8")));
        stamp = next;
      }
    } catch {
      // A missing file means nothing was ever switched off. A half-written one
      // keeps the last good answer; the next call reads it again.
    }
    return current;
  };
}
