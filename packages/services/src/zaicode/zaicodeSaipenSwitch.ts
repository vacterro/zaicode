import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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

/** SAIPEN drives this project: its memory is there and the operator has not switched it off. */
export function projectHasSaipen(
  workspacePath: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return (
    isZaicodeSaipenOn(readSwitch(), { workspaceKey: workspacePath }) &&
    exists(join(workspacePath, ".saipen"))
  );
}

/**
 * SAIPEN 0.0.1 governs this project: its own store `.saipen0/` is there and
 * the operator has not switched SAIPEN off. The 8.x store and the 0.x store
 * are separate folders; a project may carry both, and 0.x wins when it does.
 */
export function projectHasSaipen0(
  workspacePath: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return (
    isZaicodeSaipenOn(readSwitch(), { workspaceKey: workspacePath }) &&
    exists(join(workspacePath, ".saipen0"))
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
