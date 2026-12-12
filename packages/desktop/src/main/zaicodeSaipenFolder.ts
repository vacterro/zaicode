import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  countZaicodeOpenBoardTickets,
  type ZaicodeSaipenFolderInfo,
  type ZaicodeSaipenWipeRefusal,
} from "@zcode/shared";
import { resolveZaicodeSaipenHome } from "./zaicodeSaipenProjection.js";

/** Evidence folders can hold tens of thousands of files; the dialog must not wait for all of them. */
const MAX_COUNTED_FILES = 50_000;
/**
 * A SAIPEN command keeps a journal in `recovery/ops` while it writes. An older
 * one was left by a command that died, and a stuck project is a good reason to
 * start fresh.
 */
const LIVE_JOURNAL_MS = 2 * 60_000;

export interface ZaicodeSaipenFolderWorld {
  homeDir: string;
  saipenHome(projectPath: string): Promise<string | null>;
  now(): number;
}

const REAL_WORLD: ZaicodeSaipenFolderWorld = {
  homeDir: homedir(),
  saipenHome: (projectPath) => resolveZaicodeSaipenHome(projectPath),
  now: () => Date.now(),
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
  const identity = JSON.stringify([path, String(info.dev), String(info.ino), String(info.birthtimeNs)]);
  if (await isShared(project, path, world)) return { path, identity, refusal: "shared" };
  return { path, identity, refusal: (await isBeingWritten(path, world.now())) ? "busy" : null };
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

async function isBeingWritten(folder: string, now: number): Promise<boolean> {
  const ops = join(folder, "recovery", "ops");
  let names: string[];
  try {
    names = await readdir(ops);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  for (const name of names) {
    const info = await stat(join(ops, name)).catch(() => null);
    if (!info || now - info.mtimeMs < LIVE_JOURNAL_MS) return true;
  }
  return false;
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
