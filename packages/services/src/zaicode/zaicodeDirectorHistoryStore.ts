/**
 * T-619: bounded Host-backed durable history pagination over `director-events.ndjson`.
 *
 * Uses per-file byte-offset indexing so navigating to record 1, record 500, or
 * record 1,000 reads bounded slices without returning thousands of records to
 * Renderer on every refresh. The immutable NDJSON log remains the single source
 * of truth and replays cleanly across Host restarts.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeDirectorHistoryCategory,
  ZaicodeDirectorHistoryPage,
  ZaicodeDirectorHistoryQuery,
  ZaicodeDirectorHistoryRecord,
  ZaicodeDirectorLifecycleRecord,
} from "@zcode/shared";

const DEFAULT_PAGE_LIMIT = 25;
const MAX_PAGE_LIMIT = 200;
const INDEX_CHUNK_BYTES = 64 * 1024;

interface FileLineIndex {
  size: number;
  mtimeMs: number;
  /** Byte offset where each non-empty line starts, paired with its byte length. */
  lines: Array<{ offset: number; length: number }>;
}

const fileIndexCache = new Map<string, FileLineIndex>();

/** Build or reuse a byte-offset line index for one NDJSON file. */
function getLineIndex(filePath: string): FileLineIndex | null {
  if (!existsSync(filePath)) {
    fileIndexCache.delete(filePath);
    return null;
  }
  const stat = statSync(filePath);
  const cached = fileIndexCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached;
  }
  const lines: Array<{ offset: number; length: number }> = [];
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(Math.min(INDEX_CHUNK_BYTES, Math.max(1, stat.size)));
    let filePos = 0;
    let lineStart = 0;
    let hasNonWhitespace = false;
    while (filePos < stat.size) {
      const read = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - filePos), filePos);
      if (read <= 0) break;
      for (let i = 0; i < read; i += 1) {
        const byte = buffer[i]!;
        const absPos = filePos + i;
        if (byte === 0x0a) {
          if (hasNonWhitespace) {
            lines.push({ offset: lineStart, length: absPos - lineStart });
          }
          lineStart = absPos + 1;
          hasNonWhitespace = false;
        } else if (byte !== 0x0d && byte !== 0x20 && byte !== 0x09) {
          hasNonWhitespace = true;
        }
      }
      filePos += read;
    }
    if (hasNonWhitespace && lineStart < stat.size) {
      lines.push({ offset: lineStart, length: stat.size - lineStart });
    }
  } finally {
    closeSync(fd);
  }
  const next: FileLineIndex = { size: stat.size, mtimeMs: stat.mtimeMs, lines };
  fileIndexCache.set(filePath, next);
  return next;
}

function readIndexedRecord(
  fd: number,
  entry: { offset: number; length: number },
): ZaicodeDirectorLifecycleRecord | null {
  const buf = Buffer.allocUnsafe(entry.length);
  const read = readSync(fd, buf, 0, entry.length, entry.offset);
  if (read <= 0) return null;
  const line = buf.toString("utf8", 0, read).trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as Partial<ZaicodeDirectorLifecycleRecord>;
    if (parsed && typeof parsed.id === "string" && typeof parsed.key === "string") {
      return parsed as ZaicodeDirectorLifecycleRecord;
    }
  } catch {
    // Ignore trailing partial line after an abrupt crash.
  }
  return null;
}

function extractEvidenceField(evidence: readonly string[], prefix: string): string | null {
  const line = evidence.find((entry) => entry.startsWith(prefix));
  if (!line) return null;
  const value = line.slice(prefix.length).trim();
  return value.length > 0 ? value : null;
}

function toHistoryRecord(
  campaignId: string,
  eventSequence: number,
  record: ZaicodeDirectorLifecycleRecord,
): ZaicodeDirectorHistoryRecord {
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  const jobId =
    extractEvidenceField(evidence, "job ")?.split(/\s+/)[0] ??
    extractEvidenceField(evidence, "jobId ") ??
    null;
  const artifactRef =
    extractEvidenceField(evidence, "artifact ") ??
    extractEvidenceField(evidence, "report ") ??
    extractEvidenceField(evidence, "layer ") ??
    null;
  return {
    eventId: record.id,
    eventSequence,
    at: record.at,
    campaignId,
    workspaceKey: record.workspaceKey,
    project: record.project,
    kind: record.kind,
    state: record.state,
    stage: record.stage ?? null,
    modelIdentity: record.modelIdentity ?? null,
    jobId,
    evidence,
    ticketId: record.ticketId ?? null,
    artifactRef,
  };
}

function matchesCategory(record: ZaicodeDirectorHistoryRecord, category: ZaicodeDirectorHistoryCategory): boolean {
  const combined = `${record.kind} ${record.state} ${record.evidence.join(" ")}`;
  switch (category) {
    case "ALL":
      return true;
    case "PROJECT":
      return record.workspaceKey.length > 0;
    case "MODEL":
      return record.modelIdentity !== null || /\bmodel\b|MODEL_REQUEST|director-chat/i.test(combined);
    case "TOOLS":
      return record.jobId !== null || /\btool\b|TOOL_|commandId|job\b/i.test(combined);
    case "FEEDBACK":
      return /feedback|delivery|executor|reply|REMEDIATION|DIRECTOR_FEEDBACK/i.test(combined);
    case "ERRORS":
      return /error|fail|refused|rejected|denied/i.test(combined);
    case "BLOCKERS":
      return record.state === "BLOCKED" || record.state === "NO_PROGRESS" || record.state === "WAITING_AUTHORIZATION" || /block|no_progress|hard_wait|authority/i.test(combined);
    case "VERIFICATION":
      return /verif|test|build|receipt|clean|CONVERGED/i.test(combined);
    case "RESOURCE":
      return /token|cost|budget|resource|slot|MODEL_CALL_LIMIT/i.test(combined);
  }
}

function matchesFilters(
  record: ZaicodeDirectorHistoryRecord,
  filters: ZaicodeDirectorHistoryQuery["filters"],
): boolean {
  if (!filters) return true;
  if (filters.workspaceKey && record.workspaceKey !== filters.workspaceKey) return false;
  if (filters.category && filters.category !== "ALL" && !matchesCategory(record, filters.category)) {
    return false;
  }
  if (filters.modelIdentity) {
    const expected = filters.modelIdentity.trim().toLowerCase();
    const actual = (record.modelIdentity ?? "").toLowerCase();
    if (!actual.includes(expected)) return false;
  }
  if (filters.jobId) {
    const expected = filters.jobId.trim().toLowerCase();
    const actual = `${record.jobId ?? ""} ${record.evidence.join(" ")}`.toLowerCase();
    if (!actual.includes(expected)) return false;
  }
  if (filters.errorsOnly && !matchesCategory(record, "ERRORS")) return false;
  if (filters.blockersOnly && !matchesCategory(record, "BLOCKERS")) return false;
  return true;
}

function hasActiveFilters(filters: ZaicodeDirectorHistoryQuery["filters"]): boolean {
  if (!filters) return false;
  return Boolean(
    filters.workspaceKey ||
      (filters.category && filters.category !== "ALL") ||
      filters.modelIdentity ||
      filters.jobId ||
      filters.errorsOnly ||
      filters.blockersOnly,
  );
}

function parseCursorOffset(cursor: string | null | undefined): number | null {
  if (!cursor) return null;
  const match = /^off:(\d+)$/.exec(cursor.trim());
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function formatCursorOffset(offset: number): string {
  return `off:${Math.max(0, Math.trunc(offset))}`;
}

/**
 * Query durable Director history across one campaign (fast byte-offset slice
 * when unfiltered) or all campaigns, returning strictly bounded pages.
 */
export function queryDirectorHistoryStore(
  rootDir: string,
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  query: ZaicodeDirectorHistoryQuery = {},
): ZaicodeDirectorHistoryPage {
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.trunc(query.limit ?? DEFAULT_PAGE_LIMIT)));
  const order = query.order === "oldest" ? "oldest" : "newest";
  const filters = query.filters;
  const targetCampaigns = query.campaignId
    ? campaigns.filter((campaign) => campaign.autopilotId === query.campaignId)
    : campaigns;

  // Fast path: single campaign without filters reads ONLY the requested page's
  // byte offsets directly from director-events.ndjson (O(limit) disk reads).
  if (targetCampaigns.length === 1 && !hasActiveFilters(filters)) {
    const campaign = targetCampaigns[0]!;
    const logPath = join(rootDir, campaign.autopilotId, "director-events.ndjson");
    const index = getLineIndex(logPath);
    if (index && index.lines.length > 0) {
      const total = index.lines.length;
      const pageCount = Math.max(1, Math.ceil(total / limit));
      const cursorOffset = parseCursorOffset(query.cursor);
      const offset =
        cursorOffset !== null
          ? Math.min(Math.max(0, total - 1), cursorOffset)
          : (Math.max(1, Math.min(pageCount, Math.trunc(query.page ?? 1))) - 1) * limit;
      const page = Math.floor(offset / limit) + 1;
      const entries: ZaicodeDirectorHistoryRecord[] = [];
      const fd = openSync(logPath, "r");
      try {
        for (let i = 0; i < limit && offset + i < total; i += 1) {
          const lineIdx = order === "newest" ? total - 1 - (offset + i) : offset + i;
          const raw = readIndexedRecord(fd, index.lines[lineIdx]!);
          if (!raw) continue;
          entries.push(toHistoryRecord(campaign.autopilotId, lineIdx + 1, raw));
        }
      } finally {
        closeSync(fd);
      }
      const nextOffset = offset + limit < total ? offset + limit : null;
      const prevOffset = offset > 0 ? Math.max(0, offset - limit) : null;
      return {
        entries,
        total,
        page,
        pageSize: limit,
        pageCount,
        cursor: formatCursorOffset(offset),
        nextCursor: nextOffset !== null ? formatCursorOffset(nextOffset) : null,
        prevCursor: prevOffset !== null ? formatCursorOffset(prevOffset) : null,
        hasMoreOlder: order === "newest" ? nextOffset !== null : prevOffset !== null,
        hasMoreNewer: order === "newest" ? prevOffset !== null : nextOffset !== null,
        source: "ndjson_durable",
      };
    }
  }

  // General path (filtered or multi-campaign): stream-scan indexed lines and
  // retain only matching records in bounded order; only the requested page is returned.
  const matched: ZaicodeDirectorHistoryRecord[] = [];
  for (const campaign of targetCampaigns) {
    const logPath = join(rootDir, campaign.autopilotId, "director-events.ndjson");
    const index = getLineIndex(logPath);
    if (index && index.lines.length > 0) {
      const fd = openSync(logPath, "r");
      try {
        for (let lineIdx = 0; lineIdx < index.lines.length; lineIdx += 1) {
          const raw = readIndexedRecord(fd, index.lines[lineIdx]!);
          if (!raw) continue;
          const record = toHistoryRecord(campaign.autopilotId, lineIdx + 1, raw);
          if (matchesFilters(record, filters)) matched.push(record);
        }
      } finally {
        closeSync(fd);
      }
    } else {
      const inline = campaign.directorEvents ?? [];
      for (let i = 0; i < inline.length; i += 1) {
        const record = toHistoryRecord(campaign.autopilotId, i + 1, inline[i]!);
        if (matchesFilters(record, filters)) matched.push(record);
      }
    }
  }

  matched.sort((left, right) => {
    const cmp =
      left.at.localeCompare(right.at) ||
      left.eventSequence - right.eventSequence ||
      left.eventId.localeCompare(right.eventId);
    return order === "oldest" ? cmp : -cmp;
  });

  const total = matched.length;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const cursorOffset = parseCursorOffset(query.cursor);
  const offset =
    total === 0
      ? 0
      : cursorOffset !== null
        ? Math.min(Math.max(0, total - 1), cursorOffset)
        : (Math.max(1, Math.min(pageCount, Math.trunc(query.page ?? 1))) - 1) * limit;
  const page = total === 0 ? 1 : Math.floor(offset / limit) + 1;
  const nextOffset = offset + limit < total ? offset + limit : null;
  const prevOffset = offset > 0 ? Math.max(0, offset - limit) : null;
  return {
    entries: matched.slice(offset, offset + limit),
    total,
    page,
    pageSize: limit,
    pageCount,
    cursor: formatCursorOffset(offset),
    nextCursor: nextOffset !== null ? formatCursorOffset(nextOffset) : null,
    prevCursor: prevOffset !== null ? formatCursorOffset(prevOffset) : null,
    hasMoreOlder: order === "newest" ? nextOffset !== null : prevOffset !== null,
    hasMoreNewer: order === "newest" ? prevOffset !== null : nextOffset !== null,
    source: "ndjson_durable",
  };
}

/** Clear cached byte-offset indices (used by tests or after external file replacement). */
export function clearDirectorHistoryIndexCache(): void {
  fileIndexCache.clear();
}
