import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLock } from "@zcode/shared/node";
import { maybeThrowInjectedFsFault } from "../fs/fsFaultInjection.js";
import {
  ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorLifecycleRecord,
  type ZaicodeDirectorOneshotRecord,
} from "@zcode/shared";

/** Maximum recent Director events kept inline in campaign.json; full history lives in director-events.ndjson. */
export const ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT = 100;

/** Root-adjacent directory for the global audit-slot leases (never a campaign). */
const GLOBAL_AUDIT_SLOT_DIR = "_audit-slots";

/**
 * A lease younger than this is honoured even when its campaign projection has
 * not caught up yet: admission spans a generation call and a campaign save, and
 * reaping mid-admission would let a second campaign take the same slot.
 */
const AUDIT_SLOT_SETTLE_MS = 2 * 60 * 1000;

/** Durable ownership of one global Director audit slot (unbounded set). */
export interface ZaicodeAuditSlotOwner {
  leaseId: string;
  /** 1-based physical slot, stable for diagnostics. */
  slot: number;
  autopilotId: string;
  workspaceKey: string;
  /** Bound once the audit campaign exists; null during admission. */
  auditCampaignId: string | null;
  acquiredAt: string;
}

export interface ZaicodeAuditSlotRequest {
  autopilotId: string;
  workspaceKey: string;
  /** Per-campaign effective cap; null means unlimited (no global ceiling). */
  capacity: number | null;
  at: string;
  leaseId?: string;
}

export type ZaicodeAuditSlotAcquisition =
  | { acquired: true; lease: ZaicodeAuditSlotOwner }
  | { acquired: false; reason: "CAMPAIGN_CAP" | "GLOBAL_CAP" };

export interface ZaicodeAuditSlotSelector {
  leaseId?: string;
  autopilotId?: string;
  auditCampaignId?: string;
}

/**
 * Durable storage for the parent A3 autopilot campaign.
 *
 * The parent record is what makes "start it once" survive a host restart: it
 * names the open iteration, the source revision it audits and the findings that
 * are still open. A campaign that only lived in memory would lose exactly that
 * on the first crash, which is the failure this ticket exists to remove.
 *
 * Writes are atomic (temp file + rename) and reads validate the record's own
 * shape. A file that cannot be read back as a campaign of this schema version
 * is reported as absent rather than half-understood: a half-parsed parent would
 * silently reset iteration numbers, and a reset iteration number is a duplicate
 * dispatch waiting to happen.
 */

export interface ZaicodeAuditAutopilotStore {
  root(): string;
  load(autopilotId: string): ZaicodeAuditAutopilotCampaign | null;
  /** List every readable campaign, newest first. */
  list(): ZaicodeAuditAutopilotCampaign[];
  save(campaign: ZaicodeAuditAutopilotCampaign): void;
  /** Serialize every read-modify-write of one campaign inside this process. */
  withCampaign<T>(autopilotId: string, run: () => Promise<T> | T): Promise<T>;
  /**
   * Run a deferred follow-up with no held campaign locks. Wakes that were
   * registered inside a locked callback inherit that callback's held-set;
   * acquiring the same campaign from the wake would then look like the
   * reentrancy withCampaign refuses, even though the lock queue serializes
   * the deferred step correctly.
   */
  runDetached<T>(run: () => Promise<T> | T): Promise<T>;
  /** P1: O(1) durable dedup lookup across the full append-only Director event log. */
  hasDirectorEventKey?(autopilotId: string, key: string): boolean;
  /** P1: Append one Director lifecycle record to immutable NDJSON history without growing campaign.json. */
  appendDirectorEvent?(autopilotId: string, record: ZaicodeDirectorLifecycleRecord): void;
  /** P1: Read full append-only Director lifecycle history for reports/diagnostics. */
  readDirectorEvents?(autopilotId: string): ZaicodeDirectorLifecycleRecord[];
  /**
   * T-619: Assign durable, immutable monotonic stream sequences per `eventId`.
   * Persisted to `_stream-sequence.ndjson` so window eviction, wave session
   * switches, or Host restarts never renumber historical live stream events.
   */
  assignStreamSequences?(events: readonly { eventId: string; timestamp: string }[]): Map<string, number>;
  /**
   * Atomically reserve the next global Director audit slot. Capacity is null
   * (unlimited, the default) or the operator's explicit CUSTOM limit; there is
   * no fixed four-project or four-audit ceiling.
   *
   * The reservation is a directory creation, so two campaigns that read the
   * same free count cannot both take the last slot: one mkdir wins and the
   * other observes EEXIST. Counting campaigns alone is a check-then-act race.
   */
  acquireAuditSlot(input: ZaicodeAuditSlotRequest): ZaicodeAuditSlotAcquisition;
  /** Attach the created audit campaign to a reservation; null when it was reaped. */
  bindAuditSlot(leaseId: string, auditCampaignId: string): ZaicodeAuditSlotOwner | null;
  /** Release slot ownership by lease, audit campaign, or every lease of a campaign. */
  releaseAuditSlot(selector: ZaicodeAuditSlotSelector): number;
  /** Current durable leases, including ones whose grace window is still open. */
  listAuditSlots(): ZaicodeAuditSlotOwner[];
  /** Reclaim leases whose campaign no longer holds an open audit. */
  reconcileAuditSlots(): number;
  /**
   * SAIHANDOFF §3: the durable one-shot AUDIT+repair queue. Host-owned intent
   * that survives renderer reload and Host restart; the UI is a projection.
   */
  listDirectorOneshots(): ZaicodeDirectorOneshotRecord[];
  /** Take the shared file lock before a short synchronous read/modify/write. */
  updateDirectorOneshots<T>(apply: (records: readonly ZaicodeDirectorOneshotRecord[]) => {
    result: T;
    records?: readonly ZaicodeDirectorOneshotRecord[];
  }): Promise<T>;
  /** Admission recovery distinguishes absent campaign bytes from unreadable bytes. */
  loadOneshotAdmission(autopilotId: string): ZaicodeAuditAutopilotCampaign | null;
}

type DirectorOneshotQueueErrorCode = "ONESHOT_UNREADABLE" | "ONESHOT_CORRUPT" | "ONESHOT_UNSUPPORTED_SCHEMA" | "ONESHOT_INVALID_RECORDS";

class DirectorOneshotQueueError extends Error {
  constructor(readonly code: DirectorOneshotQueueErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, { cause });
  }
}

function isCampaign(value: unknown): value is ZaicodeAuditAutopilotCampaign {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ZaicodeAuditAutopilotCampaign>;
  return (
    record.schemaVersion === ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION &&
    typeof record.autopilotId === "string" &&
    record.autopilotId.length > 0 &&
    typeof record.operatorActionId === "string" &&
    Array.isArray(record.projects) &&
    typeof record.state === "string"
  );
}

export function createZaicodeAuditAutopilotStore(options: { rootDir: () => string }): ZaicodeAuditAutopilotStore {
  const locks = new Map<string, Promise<unknown>>();
  // T-647: which campaign locks the CURRENT async chain already holds. The lock
  // is a promise queue, not a reentrant mutex; a locked callback that awaited
  // another acquisition of the same id waited on itself forever (the confirmed
  // Director deadlock). Detecting the re-entry by async context turns that
  // silent wedge into an immediate, named refusal.
  const heldByContext = new AsyncLocalStorage<ReadonlySet<string>>();
  const eventKeyIndex = new Map<string, Set<string>>();
  /**
   * Round 2: incremental journal cache. `reconcile()` runs on EVERY
   * withCampaign acquisition and used to re-read + re-parse the entire
   * NDJSON journal, then slice the last 100 events. The journal is
   * append-only (every writer in this store appends whole lines), so the
   * cache keeps the parsed byte offset plus the key set and a bounded tail;
   * each read parses only bytes appended since the last read. A shrink
   * resets to a full parse. A trailing partial line (crash mid-append) is
   * not consumed until a later append completes it. `readDirectorEvents`
   * (diagnostics, cold path) still parses the full journal.
   */
  interface JournalCache {
    offset: number;
    keys: Set<string>;
    tail: ZaicodeDirectorLifecycleRecord[];
  }
  const journalCaches = new Map<string, JournalCache>();
  let streamSeqIndex: Map<string, number> | null = null;
  let streamMaxSeq = 0;

  const root = () => options.rootDir();

  const file = (autopilotId: string) => join(root(), autopilotId, "campaign.json");
  const eventLogFile = (autopilotId: string) => join(root(), autopilotId, "director-events.ndjson");
  const streamSeqFile = () => join(root(), "_stream-sequence.ndjson");
  const oneshotsFile = () => join(root(), "director-oneshots.json");

  const isOneshotRecord = (value: unknown): value is ZaicodeDirectorOneshotRecord => {
    if (!value || typeof value !== "object") return false;
    const record = value as Partial<ZaicodeDirectorOneshotRecord>;
    const nullableString = (item: unknown) => item === null || typeof item === "string";
    const timestamp = (item: unknown) => typeof item === "string" && Number.isFinite(Date.parse(item));
    return (
      typeof record.id === "string" &&
      record.id.length > 0 &&
      typeof record.operatorActionId === "string" &&
      record.operatorActionId.length > 0 &&
      typeof record.workspaceKey === "string" && record.workspaceKey.length > 0 &&
      typeof record.workspacePath === "string" && record.workspacePath.length > 0 &&
      typeof record.projectName === "string" && record.projectName.length > 0 &&
      nullableString(record.executorSessionId) &&
      record.requestedMode === "BOUNDED" &&
      record.requestedMaxIterations === 1 &&
      timestamp(record.enqueuedAt) &&
      ["QUEUED", "ADMISSION_PENDING", "ADMITTED", "SETTLED", "CANCELLED"].includes(record.state ?? "") &&
      (record.state !== "ADMITTED" || Boolean(record.campaignId)) &&
      Number.isSafeInteger(record.attempts) && record.attempts! >= 0 &&
      nullableString(record.campaignId) && nullableString(record.lastAdmissionReason) &&
      (record.settledAt === null || timestamp(record.settledAt)) &&
      nullableString(record.settleReason) &&
      (record.cancelRequestedAt === null || timestamp(record.cancelRequestedAt)) &&
      (record.absorbedBy === null || Boolean(record.absorbedBy &&
        nullableString(record.absorbedBy.campaignId) && nullableString(record.absorbedBy.recordId) &&
        typeof record.absorbedBy.reason === "string")) &&
      (record.executionMode === undefined || record.executionMode === "IMMEDIATE" || record.executionMode === "AFTER_TURN") &&
      (record.executorTurnId === undefined || nullableString(record.executorTurnId)) &&
      (record.eligibleAt === undefined || record.eligibleAt === null || timestamp(record.eligibleAt)) &&
      (record.nextAttemptAt === undefined || record.nextAttemptAt === null || timestamp(record.nextAttemptAt)) &&
      (record.dependency === undefined || record.dependency === null ||
        ["EXECUTOR", "MODEL_CONFIG", "STORAGE", "WORKSPACE", "RESOURCE"].includes(record.dependency)) &&
      (record.admissionCampaignId === undefined ||
        (typeof record.admissionCampaignId === "string" && /^[\da-f-]{36}$/i.test(record.admissionCampaignId))) &&
      (record.admissionGeneration === undefined || (Number.isSafeInteger(record.admissionGeneration) && record.admissionGeneration > 0))
    );
  };

  const validateOneshotRecords = (records: unknown): ZaicodeDirectorOneshotRecord[] => {
    if (!Array.isArray(records)) {
      throw new DirectorOneshotQueueError("ONESHOT_CORRUPT", "queue records are missing");
    }
    const ids = new Set<string>();
    const operations = new Set<string>();
    for (const [index, record] of records.entries()) {
      if (!isOneshotRecord(record) || ids.has(record.id) || operations.has(record.operatorActionId)) {
        throw new DirectorOneshotQueueError("ONESHOT_INVALID_RECORDS", `invalid or duplicate queue record at index ${index}`);
      }
      ids.add(record.id);
      operations.add(record.operatorActionId);
    }
    return records;
  };

  const readDirectorOneshots = (): { generation: number; records: ZaicodeDirectorOneshotRecord[] } => {
    let bytes: string;
    try {
      maybeThrowInjectedFsFault({ operation: "readFile", path: oneshotsFile() });
      bytes = readFileSync(oneshotsFile(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { generation: 0, records: [] };
      throw new DirectorOneshotQueueError("ONESHOT_UNREADABLE", "one-shot queue is temporarily unreadable", error);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes);
    } catch (error) {
      throw new DirectorOneshotQueueError("ONESHOT_CORRUPT", "one-shot queue contains invalid JSON", error);
    }
    // The initial release persisted a bare array. Read it without rewriting
    // and promote it only when a validated transaction actually changes it.
    if (Array.isArray(parsed)) return { generation: 0, records: validateOneshotRecords(parsed) };
    if (!parsed || typeof parsed !== "object" || !("schemaVersion" in parsed)) {
      throw new DirectorOneshotQueueError("ONESHOT_CORRUPT", "one-shot queue has no recognized envelope");
    }
    if (parsed.schemaVersion !== 1) {
      throw new DirectorOneshotQueueError("ONESHOT_UNSUPPORTED_SCHEMA", "one-shot queue uses an unsupported schema");
    }
    const { generation, records } = parsed as { generation?: number; records?: unknown };
    if (!Number.isSafeInteger(generation) || generation! < 1 || generation === Number.MAX_SAFE_INTEGER) {
      throw new DirectorOneshotQueueError("ONESHOT_CORRUPT", "one-shot queue has an invalid generation");
    }
    return { generation: generation!, records: validateOneshotRecords(records) };
  };

  const ensureStreamSeqIndex = (): Map<string, number> => {
    if (streamSeqIndex) return streamSeqIndex;
    streamSeqIndex = new Map<string, number>();
    streamMaxSeq = 0;
    const path = streamSeqFile();
    if (!existsSync(path)) return streamSeqIndex;
    try {
      for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as { seq?: unknown; eventId?: unknown };
          if (typeof parsed.seq === "number" && Number.isInteger(parsed.seq) && typeof parsed.eventId === "string" && parsed.eventId) {
            if (!streamSeqIndex.has(parsed.eventId)) {
              streamSeqIndex.set(parsed.eventId, parsed.seq);
            }
            if (parsed.seq > streamMaxSeq) streamMaxSeq = parsed.seq;
          }
        } catch {
          // Ignore trailing partial line after an abrupt crash.
        }
      }
    } catch {
      // Unreadable index starts clean without crashing read paths.
    }
    return streamSeqIndex;
  };

  const parseJournalLine = (line: string): ZaicodeDirectorLifecycleRecord | null => {
    const trimmed = line.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed) as Partial<ZaicodeDirectorLifecycleRecord>;
      if (parsed && typeof parsed.key === "string" && typeof parsed.id === "string") {
        return parsed as ZaicodeDirectorLifecycleRecord;
      }
    } catch {
      // Ignore trailing partial line after an abrupt crash.
    }
    return null;
  };

  /** Full parse. Cold diagnostics path (`readDirectorEvents`) only. */
  const readEventLog = (autopilotId: string): ZaicodeDirectorLifecycleRecord[] => {
    const path = eventLogFile(autopilotId);
    if (!existsSync(path)) return [];
    try {
      const records: ZaicodeDirectorLifecycleRecord[] = [];
      for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
        const record = parseJournalLine(line);
        if (record) records.push(record);
      }
      return records;
    } catch {
      return [];
    }
  };

  /**
   * Advance the incremental cache to the journal's current size and return
   * it: every key ever appended plus the bounded tail reconcile needs. The
   * same totals a full parse would yield, for an append-only journal.
   */
  const readJournalIncremental = (autopilotId: string): JournalCache => {
    const path = eventLogFile(autopilotId);
    let size: number;
    try {
      size = existsSync(path) ? statSync(path).size : 0;
    } catch {
      size = 0;
    }
    let cache = journalCaches.get(autopilotId);
    if (!cache || size < cache.offset) {
      cache = { offset: 0, keys: new Set<string>(), tail: [] };
      journalCaches.set(autopilotId, cache);
    }
    if (size === cache.offset) return cache;
    let fd: number | null = null;
    try {
      fd = openSync(path, "r");
      const boundedSize = fstatSync(fd).size;
      const start = Math.min(cache.offset, boundedSize);
      const length = boundedSize - start;
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, start);
      const text = buffer.toString("utf8");
      const lastNewline = text.lastIndexOf("\n");
      let consumedText: string;
      let consumedBytes: number;
      if (lastNewline >= 0) {
        consumedText = text.slice(0, lastNewline + 1);
        consumedBytes = Buffer.byteLength(consumedText, "utf8");
      } else if (parseJournalLine(text)) {
        // A complete record with no trailing newline (external writer):
        // consume it. Every in-store append ends with "\n", so this is the
        // cold edge, and the next in-store append starts a fresh line.
        consumedText = text;
        consumedBytes = length;
      } else {
        // Partial trailing line: leave the offset at its start so a later
        // append completes it, exactly like the full parse skipping it.
        return cache;
      }
      for (const line of consumedText.split(/\r?\n/)) {
        const record = parseJournalLine(line);
        if (!record) continue;
        cache.keys.add(record.key);
        cache.tail.push(record);
        if (cache.tail.length > ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT) {
          cache.tail.splice(0, cache.tail.length - ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT);
        }
      }
      cache.offset = start + consumedBytes;
    } catch {
      // Unreadable journal: reconcile proceeds on the cached prefix.
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Nothing to release twice.
        }
      }
    }
    return cache;
  };

  /** Reflect records this store just appended so the next read need not re-parse them. */
  const noteJournalAppended = (
    autopilotId: string,
    records: readonly ZaicodeDirectorLifecycleRecord[],
    bytesWritten: number,
  ): void => {
    const cache = journalCaches.get(autopilotId);
    if (!cache) return;
    for (const record of records) {
      cache.keys.add(record.key);
      cache.tail.push(record);
      if (cache.tail.length > ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT) {
        cache.tail.splice(0, cache.tail.length - ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT);
      }
    }
    cache.offset += bytesWritten;
  };

  const ensureEventKeys = (autopilotId: string): Set<string> => {
    let keys = eventKeyIndex.get(autopilotId);
    if (keys) {
      // The incremental journal may have grown since this set was built.
      for (const key of readJournalIncremental(autopilotId).keys) keys.add(key);
      return keys;
    }
    keys = new Set(readJournalIncremental(autopilotId).keys);
    const campaign = load(autopilotId);
    for (const record of campaign?.directorEvents ?? []) keys.add(record.key);
    eventKeyIndex.set(autopilotId, keys);
    return keys;
  };

  const slotsRoot = () => join(root(), GLOBAL_AUDIT_SLOT_DIR);
  const slotPath = (slot: number) => join(slotsRoot(), `slot-${slot + 1}`);
  const slotOwnerPath = (slot: number) => join(slotPath(slot), "owner.json");
  /**
   * SAIHANDOFF XXVI: there is no fixed global slot count. Candidates are the
   * existing slot indexes plus one fresh index, so unlimited supervision grows
   * the lease directory instead of refusing admission at four.
   */
  const slotCandidates = (): number[] => {
    let highest = -1;
    try {
      for (const entry of readdirSync(slotsRoot(), { withFileTypes: true })) {
        const match = entry.isDirectory() ? /^slot-(\d+)$/.exec(entry.name) : null;
        if (!match) continue;
        highest = Math.max(highest, Number(match[1]) - 1);
      }
    } catch {
      return [0];
    }
    return Array.from({ length: highest + 2 }, (_, index) => index);
  };

  const readSlotOwner = (slot: number): ZaicodeAuditSlotOwner | null => {
    try {
      const parsed = JSON.parse(readFileSync(slotOwnerPath(slot), "utf8")) as Partial<ZaicodeAuditSlotOwner>;
      if (typeof parsed.leaseId !== "string" || typeof parsed.autopilotId !== "string") return null;
      if (typeof parsed.slot !== "number" || typeof parsed.workspaceKey !== "string") return null;
      if (typeof parsed.acquiredAt !== "string") return null;
      return parsed as ZaicodeAuditSlotOwner;
    } catch {
      return null;
    }
  };

  const listAuditSlots = (): ZaicodeAuditSlotOwner[] => {
    const owners: ZaicodeAuditSlotOwner[] = [];
    for (const slot of slotCandidates()) {
      const owner = readSlotOwner(slot);
      if (owner) owners.push(owner);
    }
    return owners;
  };

  /** Move a slot directory aside before deleting it, so a reaper never removes a fresh lease. */
  const reapSlot = (slot: number): void => {
    const dir = slotPath(slot);
    const tombstone = `${dir}.reap-${randomUUID()}`;
    try {
      renameSync(dir, tombstone);
    } catch {
      return;
    }
    try {
      rmSync(tombstone, { recursive: true, force: true });
    } catch {
      // A leftover tombstone is inert; the slot path is already free.
    }
  };

  const auditStillOpen = (owner: ZaicodeAuditSlotOwner): boolean => {
    if (!owner.auditCampaignId) return false;
    const dir = root();
    if (!existsSync(dir)) return false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === GLOBAL_AUDIT_SLOT_DIR) continue;
      const campaign = load(entry.name);
      if (!campaign || campaign.autopilotId !== owner.autopilotId) continue;
      if (campaign.state !== "RUNNING" && campaign.state !== "WAITING_EXECUTOR") continue;
      const open = campaign.projects.some(
        (project) =>
          (project.campaignId === owner.auditCampaignId || project.directorDirectReview?.reviewId === owner.auditCampaignId) &&
          (project.state === "RUNNING" || project.state === "WAITING_EXECUTOR"),
      );
      if (open) return true;
    }
    return false;
  };

  const auditSlotIsLive = (owner: ZaicodeAuditSlotOwner, nowMs: number): boolean => {
    const acquiredMs = Date.parse(owner.acquiredAt);
    const age = Number.isFinite(acquiredMs) ? nowMs - acquiredMs : Number.POSITIVE_INFINITY;
    if (age < AUDIT_SLOT_SETTLE_MS) return true;
    return auditStillOpen(owner);
  };

  const writeCampaign = (campaign: ZaicodeAuditAutopilotCampaign): void => {
    const path = file(campaign.autopilotId);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(campaign, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
  };

  const load = (autopilotId: string): ZaicodeAuditAutopilotCampaign | null => {
    const path = file(autopilotId);
    if (!existsSync(path)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      // An unreadable or foreign record is absent, never partially trusted:
      // reading half a campaign would restart its iteration counter at zero.
      if (!isCampaign(parsed)) return null;
      if (parsed.autopilotId !== autopilotId) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  /**
   * Crash boundary repair between the append-only journal and campaign.json.
   *
   * Two writes cannot be atomic, so the two orders are reconciled instead:
   * a journal record missing from the projection is projected (and, for a
   * terminal fact on a converged project, reopened exactly as the admission
   * would have done); a projection record missing from the journal is
   * re-appended. Both directions are idempotent because the key is the
   * identity, so a replay never creates a second review or a second line.
   */
  const reconcile = (autopilotId: string): void => {
    const campaign = load(autopilotId);
    if (!campaign) return;
    // Round 2: incremental (keys = every journal key, tail = last
    // ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT records) instead of a full parse
    // on every lock acquisition. Same totals for an append-only journal.
    const journal = readJournalIncremental(autopilotId);
    const journalKeys = journal.keys;
    const known = new Set((campaign.directorEvents ?? []).map((record) => record.key));
    let changed = false;
    let journalNeedsRepair = false;

    for (const record of journal.tail) {
      if (known.has(record.key)) continue;
      campaign.directorEvents ??= [];
      campaign.directorEvents.push(record);
      campaign.directorEventsTotal = Math.max(
        (campaign.directorEventsTotal ?? 0) + 1,
        campaign.directorEvents.length,
      );
      known.add(record.key);
      changed = true;
      // Replay only the transition an admission would have made. An explicit
      // operator stop, pause or block leaves the project out of these states,
      // so it is never undone by a recovery.
      const terminalFact =
        record.kind === "JOB_TERMINAL" ||
        record.kind === "EXECUTOR_HAND_BACK" ||
        record.kind === "TICKET_TERMINAL" ||
        record.kind === "NEW_VERIFIED_SOURCE" ||
        record.kind === "OPERATOR_REQUESTED_REVIEW";
      if (!terminalFact) continue;
      const project = campaign.projects.find((entry) => entry.workspaceKey === record.workspaceKey);
      if (
        project &&
        (project.state === "CLEAN_VERIFIED" || project.state === "QUIESCENT") &&
        (campaign.state === "CLEAN_VERIFIED" || campaign.state === "QUIESCENT")
      ) {
        project.state = "RUNNING";
        project.consecutiveClean = 0;
        project.stop = null;
        project.directorConclusionStatus = null;
        project.directorStopReason = null;
        campaign.directorStopReason = null;
        campaign.stop = null;
        changed = true;
      }
    }

    for (const record of campaign.directorEvents ?? []) {
      if (journalKeys.has(record.key)) continue;
      journalNeedsRepair = true;
      break;
    }
    if (journalNeedsRepair) {
      const path = eventLogFile(autopilotId);
      mkdirSync(dirname(path), { recursive: true });
      const missing = (campaign.directorEvents ?? []).filter((record) => !journalKeys.has(record.key));
      const payload = `${missing.map((record) => JSON.stringify(record)).join("\n")}\n`;
      appendFileSync(path, payload, "utf8");
      noteJournalAppended(autopilotId, missing, Buffer.byteLength(payload, "utf8"));
    }

    if (!changed) return;
    if ((campaign.directorEvents?.length ?? 0) > ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT) {
      campaign.directorEvents = campaign.directorEvents!.slice(-ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT);
    }
    writeCampaign(campaign);
  };

  return {
    root,
    load,
    list() {
      const dir = root();
      if (!existsSync(dir)) return [];
      const campaigns: ZaicodeAuditAutopilotCampaign[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const campaign = load(entry.name);
        if (campaign) campaigns.push(campaign);
      }
      campaigns.sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1));
      return campaigns;
    },
    save(campaign) {
      writeCampaign(campaign);
    },
    withCampaign<T>(autopilotId: string, run: () => Promise<T> | T): Promise<T> {
      const alreadyHeld = heldByContext.getStore();
      if (alreadyHeld?.has(autopilotId)) {
        return Promise.reject(
          new Error(
            `ZAICODE Director campaign lock ${autopilotId} was re-acquired inside its own locked callback; ` +
              "the lock is not reentrant -- call the already-locked implementation instead",
          ),
        );
      }
      const previous = (locks.get(autopilotId) ?? Promise.resolve()) as Promise<unknown>;
      const guarded = () => {
        // Repair the crash boundary before any decision reads the campaign:
        // a lost projection otherwise looks like work that was never admitted.
        try {
          reconcile(autopilotId);
        } catch {
          // Repair is best-effort; a decision on the un-repaired record is still
          // safer than skipping the tick entirely.
        }
        const held = new Set(heldByContext.getStore() ?? []);
        held.add(autopilotId);
        return heldByContext.run(held, run);
      };
      const next = previous.then(guarded, guarded);
      const cleanup = next.then(
        () => undefined,
        () => undefined,
      );
      locks.set(autopilotId, cleanup);
      void cleanup.finally(() => {
        // Only the tail of the queue may remove the entry, or a later caller's
        // lock would be dropped and two writers would run at once.
        if (locks.get(autopilotId) === cleanup) locks.delete(autopilotId);
      });
      return next;
    },
    runDetached<T>(run: () => Promise<T> | T): Promise<T> {
      // Deferred wakes register their follow-up `.then` while a locked callback
      // is still running, so AsyncLocalStorage would hand the deferred step the
      // held-set captured at registration and falsely trip withCampaign's
      // reentrancy guard. The lock queue still serializes the deferred step;
      // only the stale held-set claim is discarded.
      return Promise.resolve(heldByContext.run(new Set<string>(), run));
    },
    hasDirectorEventKey(autopilotId, key) {
      return ensureEventKeys(autopilotId).has(key);
    },
    appendDirectorEvent(autopilotId, record) {
      const keys = ensureEventKeys(autopilotId);
      if (keys.has(record.key)) return;
      const path = eventLogFile(autopilotId);
      mkdirSync(dirname(path), { recursive: true });
      const payload = `${JSON.stringify(record)}\n`;
      appendFileSync(path, payload, "utf8");
      keys.add(record.key);
      noteJournalAppended(autopilotId, [record], Buffer.byteLength(payload, "utf8"));
    },
    readDirectorEvents(autopilotId) {
      const fromLog = readEventLog(autopilotId);
      if (fromLog.length > 0) return fromLog;
      return load(autopilotId)?.directorEvents ?? [];
    },
    assignStreamSequences(events) {
      const index = ensureStreamSeqIndex();
      const newLines: string[] = [];
      const result = new Map<string, number>();
      // Assign new IDs in deterministic chronological order so freshly arriving
      // batches receive monotonic sequences aligned with their timestamps.
      const unseen = events
        .filter((ev) => ev.eventId && !index.has(ev.eventId))
        .sort((left, right) => left.timestamp.localeCompare(right.timestamp) || left.eventId.localeCompare(right.eventId));
      for (const ev of unseen) {
        if (index.has(ev.eventId)) continue;
        streamMaxSeq += 1;
        index.set(ev.eventId, streamMaxSeq);
        newLines.push(JSON.stringify({ seq: streamMaxSeq, eventId: ev.eventId, timestamp: ev.timestamp }));
      }
      if (newLines.length > 0) {
        const path = streamSeqFile();
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${newLines.join("\n")}\n`, "utf8");
      }
      for (const ev of events) {
        const seq = index.get(ev.eventId);
        if (seq !== undefined) result.set(ev.eventId, seq);
      }
      return result;
    },
    acquireAuditSlot(input) {
      // null = unlimited (no campaign cap); CUSTOM supplies its positive limit.
      const capacity = input.capacity === null ? null : Math.max(1, Math.trunc(input.capacity));
      const leaseId = input.leaseId ?? randomUUID();
      const nowMs = Date.now();
      mkdirSync(slotsRoot(), { recursive: true });
      // Reclaim dead leases first. The settle window keeps a lease that is
      // between mkdir and its first campaign save, so reaping cannot overbook.
      for (const slot of slotCandidates()) {
        const owner = readSlotOwner(slot);
        if (owner) {
          if (!auditSlotIsLive(owner, nowMs)) reapSlot(slot);
          continue;
        }
        if (!existsSync(slotPath(slot))) continue;
        try {
          const dirAge = nowMs - statSync(slotPath(slot)).mtimeMs;
          if (dirAge > AUDIT_SLOT_SETTLE_MS) reapSlot(slot);
        } catch {
          // Another owner reaped it between exists() and stat().
        }
      }
      const ownLive = listAuditSlots().filter(
        (owner) => owner.autopilotId === input.autopilotId && auditSlotIsLive(owner, nowMs),
      ).length;
      if (capacity !== null && ownLive >= capacity) return { acquired: false, reason: "CAMPAIGN_CAP" };
      for (const slot of slotCandidates()) {
        try {
          mkdirSync(slotPath(slot));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw error;
        }
        const lease: ZaicodeAuditSlotOwner = {
          leaseId,
          slot: slot + 1,
          autopilotId: input.autopilotId,
          workspaceKey: input.workspaceKey,
          auditCampaignId: null,
          acquiredAt: input.at,
        };
        try {
          writeFileSync(slotOwnerPath(slot), `${JSON.stringify(lease)}\n`, "utf8");
        } catch (error) {
          try {
            rmSync(slotPath(slot), { recursive: true, force: true });
          } catch {
            // The empty directory is inert and will be reaped after the settle window.
          }
          throw error;
        }
        return { acquired: true, lease };
      }
      return { acquired: false, reason: "GLOBAL_CAP" };
    },
    bindAuditSlot(leaseId, auditCampaignId) {
      for (const slot of slotCandidates()) {
        const owner = readSlotOwner(slot);
        if (!owner || owner.leaseId !== leaseId) continue;
        if (owner.auditCampaignId && owner.auditCampaignId !== auditCampaignId) return null;
        const updated: ZaicodeAuditSlotOwner = { ...owner, auditCampaignId };
        try {
          writeFileSync(slotOwnerPath(slot), `${JSON.stringify(updated)}\n`, "utf8");
        } catch {
          return null;
        }
        return updated;
      }
      return null;
    },
    releaseAuditSlot(selector) {
      let released = 0;
      for (const slot of slotCandidates()) {
        const owner = readSlotOwner(slot);
        if (!owner) continue;
        const matchesLease = selector.leaseId !== undefined && owner.leaseId === selector.leaseId;
        const matchesAudit =
          selector.auditCampaignId !== undefined && owner.auditCampaignId === selector.auditCampaignId;
        const matchesCampaignOnly =
          selector.leaseId === undefined &&
          selector.auditCampaignId === undefined &&
          selector.autopilotId !== undefined &&
          owner.autopilotId === selector.autopilotId;
        if (!matchesLease && !matchesAudit && !matchesCampaignOnly) continue;
        reapSlot(slot);
        released += 1;
      }
      return released;
    },
    listAuditSlots,
    reconcileAuditSlots() {
      const nowMs = Date.now();
      let reaped = 0;
      for (const slot of slotCandidates()) {
        const owner = readSlotOwner(slot);
        if (!owner || auditSlotIsLive(owner, nowMs)) continue;
        reapSlot(slot);
        reaped += 1;
      }
      return reaped;
    },
    listDirectorOneshots: () => readDirectorOneshots().records,
    updateDirectorOneshots(apply) {
      return withFileLock(oneshotsFile(), async () => {
        const { generation, records } = readDirectorOneshots();
        const updated = apply(records);
        if (updated.records) {
          validateOneshotRecords(updated.records);
          const path = oneshotsFile();
          mkdirSync(dirname(path), { recursive: true });
          const tmp = `${path}.${randomUUID()}.tmp`;
          try {
            const envelope = { schemaVersion: 1, generation: generation + 1, records: updated.records };
            writeFileSync(tmp, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: "utf8", flush: true });
            maybeThrowInjectedFsFault({ operation: "rename", path });
            renameSync(tmp, path);
          } finally {
            // A failed replacement leaves the former canonical generation.
            try { rmSync(tmp, { force: true }); } catch { /* An uncommitted temp file is never read. */ }
          }
        }
        return updated.result;
      });
    },
    loadOneshotAdmission(autopilotId) {
      let bytes: string;
      try {
        bytes = readFileSync(file(autopilotId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const campaign: unknown = JSON.parse(bytes);
      if (!isCampaign(campaign) || campaign.autopilotId !== autopilotId) {
        throw new Error(`unreadable one-shot admission ${autopilotId}`);
      }
      return campaign;
    },
  };
}
