/**
 * SAIPEN 0.0.1 handoff inbox delivery (`<project>/audit/ingest/`).
 *
 * SAIPEN 0.0.1's inbox is a plain folder (`docs/HANDOFF.md`): a delivery is one
 * new Markdown file in `audit/ingest/`, never an edit of an existing one, and
 * never a half-written file a reader could see.
 *
 * The producer of record is SAIPEN's own verified command,
 * `saipen handoff send <dir> - [--title T]`: it holds `audit/ingest/.lock`
 * (which serializes it with every SAIPEN claim/release/done), first settles
 * what a crashed SAIPEN move left behind, and links the file into place
 * without replacing anything. `deliverSaipen0HandoffPreferringSaipen` uses it
 * whenever the 0.0.1 binary is installed.
 *
 * `deliverSaipen0Handoff` is the standalone fallback for a machine without
 * the binary. Its guarantees, each covered by a test:
 * - never replaces a file: the final name is created by `link` (EEXIST when
 *   taken) or, on a file system without hard links, by an exclusive copy
 *   (`COPYFILE_EXCL`, fails when the name exists). It never renames onto a
 *   name: on Windows a rename replaces an existing file;
 * - the delivered bytes are the input's UTF-8 bytes, verified by reading back;
 * - concurrent writers each get their own name, none is lost;
 * - a crash before the final name exists leaves only ZAICODE's own temporary
 *   file (`.zaicode-handoff-*.tmp`, never SAIPEN's `.saipen-*` prefix that
 *   SAIPEN's settle step deletes) and the audit campaign, the source of
 *   truth, delivers again. Only the copy path can leave a partial file under
 *   the final name (a crash mid-copy); the link path cannot.
 * - an identical handoff already waiting (a retry after a crash that
 *   delivered but was not recorded) is reported as delivered, not repeated.
 */
import { spawn } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { resolveSaipen0Executable } from "./zaicodeSaipenV1.js";

export const SAIPEN0_INGEST = "audit/ingest";
export const SAIPEN0_ARCHIVE = "audit/archive";
const MAX_SLUG_CHARS = 48;
const MAX_NAME_ATTEMPTS = 999;

export interface DeliverSaipen0HandoffInput {
  projectPath: string;
  /** The whole deliverable, verbatim. */
  text: string;
  /** Name hint; the default is the first non-empty line of the text. */
  title?: string;
  /** Test clock. Default: now. */
  at?: Date;
  /** Test pid for the temporary file name. Default: process.pid. */
  pid?: number;
  /** Test hook: the hard-link call (to simulate a file system without links). */
  link?: (existingPath: string, newPath: string) => void;
}

export type DeliverSaipen0HandoffResult =
  | {
      ok: true;
      name: string;
      rel: string;
      path: string;
      /** Who wrote it: SAIPEN's own command, or this module's fallback. */
      via?: "saipen" | "fallback";
      /** An identical handoff was already waiting; nothing new was written. */
      existing?: boolean;
    }
  | {
      ok: false;
      code: "EMPTY_HANDOFF" | "NOT_A_PROJECT" | "NO_FREE_NAME" | "WRITE_FAILED";
      detail: string;
    };

/** The first non-empty line, without heading marks (SAIPEN `inbox::title`). */
export function saipen0HandoffTitle(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim().replace(/^#+/, "").trim();
    if (value) return value;
  }
  return "";
}

/** ASCII lowercase, dashes between words, 48 characters (SAIPEN `inbox::slug`). */
export function saipen0HandoffSlug(value: string): string {
  let out = "";
  for (const ch of value) {
    if (/^[A-Za-z0-9]$/.test(ch)) {
      out += ch.toLowerCase();
    } else if (out.length > 0 && !out.endsWith("-")) {
      out += "-";
    }
    if (out.length >= MAX_SLUG_CHARS) break;
  }
  const slug = out.replace(/^-+|-+$/g, "");
  return slug || "handoff";
}

/** `<UTC YYYYMMDD>-<UTC HHMMSS>-<slug>`: the stem SAIPEN `handoff send` uses. */
export function saipen0HandoffStem(text: string, titleHint?: string, at: Date = new Date()): string {
  const stamp = at.toISOString().replace(/[^0-9]/g, "").slice(0, 14);
  const head = titleHint !== undefined ? titleHint : saipen0HandoffTitle(text);
  return `${stamp.slice(0, 8)}-${stamp.slice(8, 14)}-${saipen0HandoffSlug(head)}`;
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
}

function writeTemporary(tmpPath: string, bytes: Buffer): void {
  // `wx`: a temp name left by another live writer is never truncated.
  const fd = openSync(tmpPath, "wx");
  try {
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function sameBytes(path: string, bytes: Buffer): boolean {
  try {
    return readFileSync(path).equals(bytes);
  } catch {
    return false;
  }
}

/**
 * A waiting or taken handoff with exactly these bytes: a delivery that
 * happened but was never recorded (crash or lost answer). Archived ones are
 * not matched: their text has the result appended, and a handled handoff may
 * legitimately be sent again.
 */
export function findWaitingSaipen0Handoff(projectPath: string, text: string): { name: string; path: string } | null {
  const ingest = join(projectPath, "audit", "ingest");
  const bytes = Buffer.from(text, "utf8");
  let names: string[];
  try {
    names = readdirSync(ingest);
  } catch {
    return null;
  }
  for (const file of names.sort()) {
    if (file.startsWith(".") || !file.endsWith(".md")) continue;
    const path = join(ingest, file);
    try {
      if (statSync(path).size !== bytes.length) continue;
    } catch {
      continue;
    }
    if (sameBytes(path, bytes)) return { name: file.replace(/(\.taken)?\.md$/, ""), path };
  }
  return null;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

function nameTaken(ingest: string, archive: string, name: string): boolean {
  for (const dir of [ingest, archive]) {
    for (const suffix of [".md", ".taken.md"]) {
      if (existsSync(join(dir, name + suffix))) return true;
    }
  }
  return false;
}

/**
 * Put a new handoff file into `<project>/audit/ingest/` without ever
 * replacing an existing name or exposing a partial write.
 */
export function deliverSaipen0Handoff(input: DeliverSaipen0HandoffInput): DeliverSaipen0HandoffResult {
  const text = String(input.text ?? "");
  if (!text.trim()) {
    return { ok: false, code: "EMPTY_HANDOFF", detail: "the handoff is empty" };
  }
  if (!existsSync(input.projectPath)) {
    return {
      ok: false,
      code: "NOT_A_PROJECT",
      detail: `${input.projectPath} is not a directory`,
    };
  }

  const ingest = join(input.projectPath, "audit", "ingest");
  const archive = join(input.projectPath, "audit", "archive");
  try {
    mkdirSync(ingest, { recursive: true });
  } catch (error) {
    return {
      ok: false,
      code: "WRITE_FAILED",
      detail: `${ingest}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const already = findWaitingSaipen0Handoff(input.projectPath, text);
  if (already) {
    return { ok: true, name: already.name, rel: `${SAIPEN0_INGEST}/${basename(already.path)}`, path: already.path, via: "fallback", existing: true };
  }

  const bytes = Buffer.from(text, "utf8");
  const stem = saipen0HandoffStem(text, input.title, input.at ?? new Date());
  // ZAICODE's own temp prefix: SAIPEN's settle deletes `.saipen-*` files.
  const tmp = join(ingest, `.zaicode-handoff-${stem}.${input.pid ?? process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    writeTemporary(tmp, bytes);
  } catch (error) {
    removeQuietly(tmp);
    return {
      ok: false,
      code: "WRITE_FAILED",
      detail: `${tmp}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let hardLinks = true;
  for (let i = 1; i <= MAX_NAME_ATTEMPTS; i += 1) {
    const name = i === 1 ? stem : `${stem}-${i}`;
    if (nameTaken(ingest, archive, name)) continue;
    const dest = join(ingest, `${name}.md`);
    try {
      if (hardLinks) {
        // Fails with EEXIST when another writer won the name: never replaces.
        (input.link ?? linkSync)(tmp, dest);
      } else {
        // No hard links here (FAT, exFAT, some shares). An exclusive copy
        // creates the name only when it is free: never replaces either.
        copyFileSync(tmp, dest, fsConstants.COPYFILE_EXCL);
      }
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") continue;
      if (hardLinks && (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS" || code === "EINVAL")) {
        hardLinks = false;
        i -= 1;
        continue;
      }
      removeQuietly(tmp);
      return {
        ok: false,
        code: "WRITE_FAILED",
        detail: `${dest}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!sameBytes(dest, bytes)) {
      // Never claim a delivery whose bytes are not the input's. The file is
      // left for the receiver to see; the temp keeps the full text.
      return { ok: false, code: "WRITE_FAILED", detail: `${dest}: the delivered bytes differ from the handoff (temp kept: ${tmp})` };
    }
    removeQuietly(tmp);
    return { ok: true, name, rel: `${SAIPEN0_INGEST}/${name}.md`, path: dest, via: "fallback" };
  }

  removeQuietly(tmp);
  return { ok: false, code: "NO_FREE_NAME", detail: `no free name for ${stem} in ${ingest}` };
}

export interface DeliverViaSaipenOptions {
  /** Explicit 0.0.1 binary; undefined: resolved like every other 0.x call; null: none. */
  exe?: string | null;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Test hook: replace the process call (receives stdin, returns stdout). */
  run?: (exe: string, args: string[], cwd: string, stdin: string) => Promise<string>;
}

function runSend(exe: string, args: string[], cwd: string, stdin: string, timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolvePromise(stdout);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(`exited ${code ?? "unknown"}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(Buffer.from(stdin, "utf8"));
  });
}

/**
 * Deliver a handoff with SAIPEN's own `saipen handoff send` when the 0.0.1
 * binary is installed (the verified writer: lock, settle, no-replace link),
 * else with the standalone fallback above. A binary that is present but
 * fails is a failure, reported as such: the fallback never races a SAIPEN
 * writer that may still be holding the inbox. The result is checked on disk:
 * the named file must hold exactly the handoff's bytes.
 */
export async function deliverSaipen0HandoffPreferringSaipen(
  input: DeliverSaipen0HandoffInput,
  options: DeliverViaSaipenOptions = {},
): Promise<DeliverSaipen0HandoffResult> {
  const text = String(input.text ?? "");
  if (!text.trim()) return { ok: false, code: "EMPTY_HANDOFF", detail: "the handoff is empty" };
  if (!existsSync(input.projectPath)) {
    return { ok: false, code: "NOT_A_PROJECT", detail: `${input.projectPath} is not a directory` };
  }
  const exe = options.exe === undefined ? resolveSaipen0Executable({ env: options.env }) : options.exe;
  if (!exe) return deliverSaipen0Handoff(input);

  const already = findWaitingSaipen0Handoff(input.projectPath, text);
  if (already) {
    return { ok: true, name: already.name, rel: `${SAIPEN0_INGEST}/${basename(already.path)}`, path: already.path, via: "saipen", existing: true };
  }
  const project = resolve(input.projectPath);
  const args = ["handoff", "send", project, "-", ...(input.title !== undefined ? ["--title", input.title] : [])];
  let stdout: string;
  try {
    stdout = options.run
      ? await options.run(exe, args, project, text)
      : await runSend(exe, args, project, text, options.timeoutMs ?? 60_000);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return deliverSaipen0Handoff(input);
    return { ok: false, code: "WRITE_FAILED", detail: `saipen handoff send failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const match = /^delivered:\s*(.+?)\s*$/m.exec(stdout);
  if (!match) {
    return { ok: false, code: "WRITE_FAILED", detail: `saipen handoff send gave no delivered path: ${stdout.trim().slice(0, 300)}` };
  }
  const path = match[1]!;
  if (!sameBytes(path, Buffer.from(text, "utf8"))) {
    return { ok: false, code: "WRITE_FAILED", detail: `${path}: the delivered bytes differ from the handoff` };
  }
  const file = basename(path);
  return { ok: true, name: file.replace(/\.md$/, ""), rel: `${SAIPEN0_INGEST}/${file}`, path, via: "saipen" };
}
