import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isZaicodAuditInteractionRecord,
  type ZaicodeAuditInteractionRecord,
} from "@zcode/shared";
import type { IZaicodeAuditInteractionJournal } from "./zaicodeAuditInteractions.js";

/**
 * Durable journal for interactions an audit policy resolved by itself.
 *
 * The host guard's in-memory set only lives as long as one job dispatch. That
 * is enough to stop a duplicate answer inside one run, and not enough for the
 * two things a restart actually asks: did this interaction already get its
 * procedural answer, and can an operator later see who decided it.
 *
 * The journal is append-only JSONL for one reason: a process that dies while
 * writing can only damage the line it was writing. A JSON array would need a
 * read-modify-write of the whole history for every entry, and a crash in the
 * middle of that loses every earlier record.
 *
 * One writer per process. Entries come from the host's interaction guard, which
 * is the only component that decides an interaction, so there is no competing
 * writer to serialize against.
 */

const JOURNAL_FILE = "interactions.jsonl";

export function createZaicodAuditInteractionJournal(options: {
  rootDir: () => string;
}): IZaicodeAuditInteractionJournal {
  const file = () => join(options.rootDir(), JOURNAL_FILE);
  // Seeded lazily so a journal written by an earlier run is visible to the very
  // first decision of this one.
  let known: Map<string, ZaicodeAuditInteractionRecord> | null = null;
  /**
   * Whether the file's last byte is a newline. A crash mid-append leaves a
   * partial line with no terminator; writing straight after it would splice a
   * good entry onto a broken one and lose BOTH. Recomputed whenever the file is
   * read, and set by every append this process makes.
   */
  let endsWithNewline = true;

  const entries = (): ZaicodeAuditInteractionRecord[] => {
    const path = file();
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    endsWithNewline = text.length === 0 || text.endsWith("\n");
    const parsed: ZaicodeAuditInteractionRecord[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const value: unknown = JSON.parse(trimmed);
        if (isZaicodAuditInteractionRecord(value)) parsed.push(value);
      } catch {
        // A torn write is not an entry; the next append starts a fresh line.
      }
    }
    return parsed;
  };

  const load = (): Map<string, ZaicodeAuditInteractionRecord> => {
    if (known) return known;
    const map = new Map<string, ZaicodeAuditInteractionRecord>();
    for (const entry of entries()) map.set(entry.interactionId, entry);
    known = map;
    return map;
  };

  return {
    wasResolved(interactionId) {
      return load().has(interactionId);
    },
    record(entry) {
      const path = file();
      mkdirSync(dirname(path), { recursive: true });
      // Reading first is what makes the torn-tail repair possible: it also
      // refreshes whether the file ends on a newline, and that answer decides
      // whether this append must open a fresh line.
      load();
      const separator = endsWithNewline ? "" : "\n";
      appendFileSync(path, `${separator}${JSON.stringify(entry)}\n`, "utf8");
      endsWithNewline = true;
      known!.set(entry.interactionId, entry);
    },
    read() {
      return entries();
    },
  };
}
