import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  countZaicodeOpenBoardTickets,
  type ZaicodeSaipenFolderInfo,
  type ZaicodeSaipenWipeRefusal,
} from "@zcode/shared";
import { saipenStoreLayout } from "@zcode/shared/node";
import { resolveZaicodeSaipenHome } from "./zaicodeSaipenProjection.js";

/** Evidence folders can hold tens of thousands of files; the dialog must not wait for all of them. */
const MAX_COUNTED_FILES = 50_000;
/** A journal this young is never called dead. Being older proves nothing by itself. */
const YOUNG_JOURNAL_MS = 2 * 60_000;
const PROCESS_LIST_TIMEOUT_MS = 20_000;
/** The SAIPEN command line. Its background service is another script and owns no journal. */
const SAIPEN_COMMAND = /[\\/]saipen\.py\b/i;

export interface ZaicodeSaipenFolderWorld {
  homeDir: string;
  saipenHome(projectPath: string): Promise<string | null>;
  now(): number;
  /** When each SAIPEN command that runs now was started, in any project. */
  saipenCommands(): Promise<number[]>;
}

const REAL_WORLD: ZaicodeSaipenFolderWorld = {
  homeDir: homedir(),
  saipenHome: (projectPath) => resolveZaicodeSaipenHome(projectPath),
  now: () => Date.now(),
  saipenCommands: listSaipenCommands,
};

interface SaipenFolder {
  identity: string;
  path: string;
  refusal: ZaicodeSaipenWipeRefusal | null;
}

/** The project's own `.saipen`, links in the project path resolved; null when there is none. */
async function saipenFolderOf(
  projectPath: string,
  world: ZaicodeSaipenFolderWorld,
): Promise<SaipenFolder | null> {
  if (!isAbsolute(projectPath)) throw new TypeError("Expected an absolute project path");
  const project = await realpath(projectPath).catch(() => null);
  if (!project) return null;
  const path = join(project, ".saipen");
  const info = await lstat(path, { bigint: true }).catch(() => null);
  if (info?.isSymbolicLink()) return { path, identity: "", refusal: "link" };
  if (!info?.isDirectory()) return null;
  // A `.saipen/` marked `saipen-rebirth 1` is a SAIPEN 0.x store (and one of
  // another format is not ours to judge): only unmarked 8.x memory is offered.
  const { layout } = saipenStoreLayout(project);
  if (layout !== "legacy" && layout !== "both") return null;
  const identity = JSON.stringify([path, String(info.dev), String(info.ino), String(info.birthtimeNs)]);
  if (await isShared(project, path, world)) return { path, identity, refusal: "shared" };
  return { path, identity, refusal: (await isInUse(path, world)) ? "busy" : null };
}

/**
 * `~/.saipen` holds the user's SAIPEN authority for every project, and the
 * SAIPEN installation serves all of them. Neither is one project's memory.
 */
async function isShared(
  project: string,
  folder: string,
  world: ZaicodeSaipenFolderWorld,
): Promise<boolean> {
  if (isInside(world.homeDir, project)) return true;
  const named = await world.saipenHome(project);
  if (!named) return false;
  const home = await realpath(named).catch(() => named);
  return isInside(home, project) && (sameFolder(home, project) || isInside(home, folder));
}

/**
 * A SAIPEN command holds `locks/core.lock` open as long as it writes, however long that
 * takes, and the system lets go of it when the command dies. Windows does not move a
 * folder with an open file in it, so moving this one onto itself asks the system and
 * changes nothing.
 *
 * One command lets go of the lock while it lives: a release waiting for its checks. Its
 * journal stays in `recovery/ops`. That journal is dead when no SAIPEN command runs that
 * is as old as it; a stuck project is a good reason to start fresh.
 */
async function isInUse(folder: string, world: ZaicodeSaipenFolderWorld): Promise<boolean> {
  const held = await rename(folder, folder).then(() => false, () => true);
  if (held) return true;
  const ops = join(folder, "recovery", "ops");
  let names: string[];
  try {
    names = await readdir(ops);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (names.length === 0) return false;
  let newest = 0;
  for (const name of names) {
    const info = await stat(join(ops, name)).catch(() => null);
    if (!info || world.now() - info.mtimeMs < YOUNG_JOURNAL_MS) return true;
    newest = Math.max(newest, info.mtimeMs);
  }
  const commands = await world.saipenCommands().catch(() => null);
  return commands === null || commands.some((startedAt) => startedAt <= newest);
}

export function listSaipenCommands(): Promise<number[]> {
  const [file, args] =
    process.platform === "win32"
      ? [
          join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Where-Object CommandLine | " +
              "ForEach-Object { $_.CreationDate.ToUniversalTime().ToString('o') + ' ' + ($_.CommandLine -replace '\\s+', ' ') }",
          ],
        ]
      : ["ps", ["-eo", "lstart=,args="]];
  return new Promise((resolve, reject) => {
    execFile(
      file as string,
      args as string[],
      {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        maxBuffer: 32 * 1024 * 1024,
        timeout: PROCESS_LIST_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout) => (error ? reject(error) : resolve(parseSaipenCommands(stdout))),
    );
  });
}

/** Each line is the start time of a process and its command line. */
export function parseSaipenCommands(table: string): number[] {
  return table
    .split(/\r?\n/)
    .filter((line) => SAIPEN_COMMAND.test(line))
    .map((line) => Date.parse(/^\s*(\d{4}-\S+|(?:\S+\s+){4}\d{4})/.exec(line)?.[1] ?? ""))
    .map((startedAt) => (Number.isNaN(startedAt) ? 0 : startedAt));
}

/** `child` is `parent` or lies below it. */
function isInside(child: string, parent: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function sameFolder(a: string, b: string): boolean {
  return relative(a, b) === "";
}

export async function inspectZaicodeSaipenFolder(
  projectPath: string,
  world = REAL_WORLD,
): Promise<ZaicodeSaipenFolderInfo | null> {
  const folder = await saipenFolderOf(projectPath, world);
  if (!folder) return null;
  const { path, identity, refusal } = folder;
  if (refusal) return { path, identity, refusal, files: 0, bytes: 0, partial: false, openTickets: null };
  let files = 0;
  let bytes = 0;
  const pending = [path];
  while (pending.length > 0 && files < MAX_COUNTED_FILES) {
    const current = pending.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const child = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(child);
        continue;
      }
      files += 1;
      bytes += (await lstat(child).catch(() => null))?.size ?? 0;
    }
  }
  const board = await readFile(join(path, "BOARD.md"), "utf8").catch(() => null);
  return {
    path,
    identity,
    refusal,
    files,
    bytes,
    partial: pending.length > 0,
    openTickets: board === null ? null : countZaicodeOpenBoardTickets(board),
  };
}

/**
 * Moves `.saipen/` to the Recycle Bin, which is also the way back. The checks
 * run again here: the folder may have changed while the dialog was open.
 *
 * A command that starts after these checks is met by Windows itself: the bin takes the
 * folder in one move, and refuses all of it while a file in it is open (measured with
 * `shell.trashItem` and a held `core.lock`: "Operation was aborted", nothing moved).
 * What cannot be excluded is a folder put in this one's place in the last millisecond;
 * that one would be in the bin, not lost.
 */
export async function trashZaicodeSaipenFolder(
  projectPath: string,
  confirmedIdentity: string,
  trash: (path: string) => Promise<void>,
  world = REAL_WORLD,
): Promise<void> {
  const folder = await saipenFolderOf(projectPath, world);
  if (!folder) throw new Error(`No .saipen folder in ${projectPath}`);
  if (folder.refusal) throw new Error(`.saipen was not deleted: ${folder.refusal}`);
  if (!confirmedIdentity || confirmedIdentity !== folder.identity) {
    throw new Error(".saipen was not deleted: inspect the folder again");
  }
  await trash(folder.path);
}
