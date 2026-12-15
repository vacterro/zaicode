/**
 * SAIPEN 0.0.1 handoff inbox delivery (`<project>/audit/ingest/`).
 *
 * SAIPEN 0.0.1's inbox is a plain folder (`docs/HANDOFF.md`): a delivery is one
 * new Markdown file in `audit/ingest/`, never an edit of an existing one, and
 * never a half-written file a reader could see. This module is the writer side
 * of that convention for ZAICODE audits: `<UTC YYYYMMDD-HHMMSS>-<slug>.md`,
 * written under a temporary dot-name and hard-linked into place (the link
 * fails with EEXIST instead of replacing). A name already waiting, taken or
 * archived is never reused; the next free `-2`, `-3` suffix is used instead.
 *
 * The 8.x `saipen audit enqueue` producer API is gone in 0.0.1. SAIPEN itself
 * reads nothing from these files: the receiving agent does, when it claims the
 * handoff (`<name>.md` -> `<name>.taken.md`).
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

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
}

export type DeliverSaipen0HandoffResult =
  | { ok: true; name: string; rel: string; path: string }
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

function writeTemporary(tmpPath: string, text: string): void {
  const fd = openSync(tmpPath, "w");
  try {
    writeSync(fd, text, 0, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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

  const stem = saipen0HandoffStem(text, input.title, input.at ?? new Date());
  const tmp = join(ingest, `.saipen-${stem}.${input.pid ?? process.pid}.tmp`);
  try {
    writeTemporary(tmp, text);
  } catch (error) {
    removeQuietly(tmp);
    return {
      ok: false,
      code: "WRITE_FAILED",
      detail: `${tmp}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  for (let i = 1; i <= MAX_NAME_ATTEMPTS; i += 1) {
    const name = i === 1 ? stem : `${stem}-${i}`;
    if (nameTaken(ingest, archive, name)) continue;
    const dest = join(ingest, `${name}.md`);
    try {
      // Hard link fails with EEXIST when another writer won the name; that is
      // the "never replace" guarantee without a compare-then-rename race.
      linkSync(tmp, dest);
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") continue;
      // A file system without hard links (FAT, exFAT, some shares): after the
      // same existence check, rename the finished temp file into place.
      if (existsSync(dest)) continue;
      try {
        renameSync(tmp, dest);
      } catch (renameError) {
        removeQuietly(tmp);
        return {
          ok: false,
          code: "WRITE_FAILED",
          detail: `${dest}: ${renameError instanceof Error ? renameError.message : String(renameError)}`,
        };
      }
      return { ok: true, name, rel: `${SAIPEN0_INGEST}/${name}.md`, path: dest };
    }
    removeQuietly(tmp);
    return { ok: true, name, rel: `${SAIPEN0_INGEST}/${name}.md`, path: dest };
  }

  removeQuietly(tmp);
  return { ok: false, code: "NO_FREE_NAME", detail: `no free name for ${stem} in ${ingest}` };
}
