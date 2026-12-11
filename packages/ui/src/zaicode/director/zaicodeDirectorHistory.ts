/**
 * T-618 / T-619: bounded history helpers for the AI Director Live Console.
 *
 * Primary path uses Host-backed `listDirectorHistory()` over the full immutable
 * `director-events.ndjson` store (1,000+ events without loading everything to
 * Renderer). The local fallback projects only snapshot events when an older
 * Host does not expose `listDirectorHistory`.
 */

import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeDirectorHistoryCategory,
  ZaicodeDirectorHistoryPage,
  ZaicodeDirectorHistoryRecord,
  ZaicodeDirectorLifecycleRecord,
} from "@zcode/shared";
import { ZAICODE_DIRECTOR_HISTORY_CATEGORIES } from "@zcode/shared";

export const DIRECTOR_HISTORY_FILTERS = ZAICODE_DIRECTOR_HISTORY_CATEGORIES;

export type DirectorHistoryFilter = ZaicodeDirectorHistoryCategory;

export interface DirectorHistoryEntry {
  eventId: string;
  eventSequence?: number;
  at: string;
  campaignId: string;
  workspaceKey: string;
  project: string;
  kind: string;
  state: string;
  stage: string | null;
  modelIdentity: string | null;
  jobId?: string | null;
  evidence: readonly string[];
  ticketId: string | null;
  artifactRef?: string | null;
}

export interface DirectorHistoryPage {
  entries: DirectorHistoryEntry[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  cursor?: string | null;
  nextCursor?: string | null;
  prevCursor?: string | null;
  hasMoreOlder?: boolean;
  hasMoreNewer?: boolean;
  source?: "ndjson_durable" | "snapshot_fallback";
}

function matches(
  event: ZaicodeDirectorLifecycleRecord,
  filter: DirectorHistoryFilter,
  workspaceKey: string | null,
): boolean {
  if (workspaceKey && event.workspaceKey !== workspaceKey) return false;
  switch (filter) {
    case "ALL":
      return true;
    case "PROJECT":
      return event.workspaceKey.length > 0;
    case "MODEL":
      return event.modelIdentity !== null;
    case "TOOLS":
      return event.evidence.some((line) => /tool|command|job/i.test(line));
    case "FEEDBACK":
      return /feedback|delivery|executor|reply/i.test(`${event.kind} ${event.state} ${event.evidence.join(" ")}`);
    case "BLOCKERS":
      return (
        event.state === "BLOCKED" ||
        event.state === "NO_PROGRESS" ||
        event.state === "WAITING_AUTHORIZATION" ||
        event.evidence.some((line) => /block|no_progress|hard_wait|authority/i.test(line))
      );
    case "ERRORS":
    case "VERIFICATION":
    case "RESOURCE":
      return event.evidence.some((line) =>
        filter === "ERRORS"
          ? /error|fail|block|denied|refused|rejected/i.test(line)
          : filter === "VERIFICATION"
            ? /verif|test|build|receipt|clean/i.test(line)
            : /token|cost|budget|resource|slot/i.test(line),
      );
  }
}

/** Normalize a Host-backed `ZaicodeDirectorHistoryPage` for the console view. */
export function adaptHostDirectorHistoryPage(page: ZaicodeDirectorHistoryPage): DirectorHistoryPage {
  return {
    entries: page.entries.map((entry: ZaicodeDirectorHistoryRecord) => ({
      eventId: entry.eventId,
      eventSequence: entry.eventSequence,
      at: entry.at,
      campaignId: entry.campaignId,
      workspaceKey: entry.workspaceKey,
      project: entry.project,
      kind: entry.kind,
      state: entry.state,
      stage: entry.stage,
      modelIdentity: entry.modelIdentity,
      jobId: entry.jobId,
      evidence: entry.evidence,
      ticketId: entry.ticketId,
      artifactRef: entry.artifactRef,
    })),
    total: page.total,
    page: page.page,
    pageSize: page.pageSize,
    pageCount: page.pageCount,
    cursor: page.cursor,
    nextCursor: page.nextCursor,
    prevCursor: page.prevCursor,
    hasMoreOlder: page.hasMoreOlder,
    hasMoreNewer: page.hasMoreNewer,
    source: "ndjson_durable",
  };
}

/** Deterministic fallback over snapshot events when Host pagination is unavailable. */
export function projectDirectorHistory(
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  options: {
    filter?: DirectorHistoryFilter;
    workspaceKey?: string | null;
    page?: number;
    pageSize?: number;
    order?: "newest" | "oldest";
  } = {},
): DirectorHistoryPage {
  const filter = options.filter ?? "ALL";
  const pageSize = Math.max(1, Math.min(200, Math.floor(options.pageSize ?? 25)));
  const order = options.order === "oldest" ? "oldest" : "newest";
  const entries = campaigns
    .flatMap((campaign) =>
      (campaign.directorEvents ?? [])
        .filter((event) => matches(event, filter, options.workspaceKey ?? null))
        .map<DirectorHistoryEntry>((event, index) => ({
          eventId: event.id,
          eventSequence: index + 1,
          at: event.at,
          campaignId: campaign.autopilotId,
          workspaceKey: event.workspaceKey,
          project: event.project,
          kind: event.kind,
          state: event.state,
          stage: event.stage,
          modelIdentity: event.modelIdentity,
          evidence: event.evidence,
          ticketId: event.ticketId ?? null,
        })),
    )
    .sort((left, right) => {
      const cmp = left.at.localeCompare(right.at) || left.eventId.localeCompare(right.eventId);
      return order === "oldest" ? cmp : -cmp;
    });
  const pageCount = Math.max(1, Math.ceil(entries.length / pageSize));
  const page = Math.max(1, Math.min(pageCount, Math.floor(options.page ?? 1)));
  const start = (page - 1) * pageSize;
  return {
    entries: entries.slice(start, start + pageSize),
    total: entries.length,
    page,
    pageSize,
    pageCount,
    hasMoreOlder: order === "newest" ? page < pageCount : page > 1,
    hasMoreNewer: order === "newest" ? page > 1 : page < pageCount,
    source: "snapshot_fallback",
  };
}
