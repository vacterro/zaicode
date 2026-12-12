import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  applyZaicodeSaipenSwitchChange,
  normalizeZaicodeSaipenSwitch,
  type ZaicodeSaipenSwitch,
  type ZaicodeSaipenSwitchChange,
} from "@zcode/shared";

/** T-815: the one file with the operator's SAIPEN switch. The Host only reads it. */
export function readZaicodeSaipenSwitch(path: string): ZaicodeSaipenSwitch {
  try {
    return normalizeZaicodeSaipenSwitch(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return normalizeZaicodeSaipenSwitch(null);
  }
}

/** Read, change and write in one step, so two windows never undo each other. */
export function changeZaicodeSaipenSwitch(
  path: string,
  change: ZaicodeSaipenSwitchChange,
): ZaicodeSaipenSwitch {
  const next = applyZaicodeSaipenSwitchChange(readZaicodeSaipenSwitch(path), change);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
  return next;
}
