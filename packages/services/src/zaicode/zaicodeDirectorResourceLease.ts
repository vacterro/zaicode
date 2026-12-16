import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withFileLock } from "@zcode/shared/node";

/**
 * Atomic Per-Resource Mutation Lease Owner (Handoff §4 / SAIPEN T-2329 §8).
 * Matches SAIPEN `context._canonical_scope_path` & `detect_scope_conflicts`
 * backed by `withFileLock` under `<storeRoot>/_resource-leases/leases.json`.
 */

export type ZaicodeResourceLeaseLaneKind =
  | "director_lane"
  | "executor_worker"
  | "reviewer_worker"
  | "repair_worker"
  | "verification"
  | "publication";

export type ZaicodeResourceLeaseState = "active" | "released" | "fenced";

export interface ZaicodeResourceLeaseRecord {
  leaseId: string;
  fencingGeneration: number;
  ownerId: string;
  laneKind: ZaicodeResourceLeaseLaneKind;
  workspaceKey: string;
  workspacePath: string;
  canonicalWorkspace: string;
  autopilotId: string | null;
  ticketId: string | null;
  sessionId: string | null;
  writePaths: string[];
  wholeWorkspace: boolean;
  readOnly: boolean;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
  state: ZaicodeResourceLeaseState;
  fencedReason?: string;
}

export interface ZaicodeResourceLeaseConflict {
  requestedOwnerId: string;
  conflictingOwnerId: string;
  conflictingLeaseId: string;
  conflictingLaneKind: ZaicodeResourceLeaseLaneKind;
  requestedPath: string;
  ownedPath: string;
}

export interface ZaicodeResourceLeaseAcquireRequest {
  ownerId: string;
  laneKind: ZaicodeResourceLeaseLaneKind;
  workspaceKey: string;
  workspacePath: string;
  autopilotId?: string | null;
  ticketId?: string | null;
  sessionId?: string | null;
  writePaths?: readonly string[];
  readOnly?: boolean;
  nowIso: string;
  ttlMs?: number;
}

export type ZaicodeResourceLeaseAcquireResult =
  | { acquired: true; lease: ZaicodeResourceLeaseRecord; renewed: boolean }
  | {
      acquired: false;
      code: "INVALID_RESOURCE_PATH" | "RESOURCE_CONFLICT";
      reason: string;
      conflicts: ZaicodeResourceLeaseConflict[];
      rejectedPaths: string[];
    };

export interface ZaicodeResourceLeaseReplaceRequest {
  workspacePath: string;
  workspaceKey: string;
  previousOwnerId?: string | null;
  previousSessionId?: string | null;
  reason: string;
  newOwnerId: string;
  newSessionId?: string | null;
  laneKind: ZaicodeResourceLeaseLaneKind;
  autopilotId?: string | null;
  ticketId?: string | null;
  writePaths?: readonly string[];
  readOnly?: boolean;
  nowIso: string;
  ttlMs?: number;
}

interface ResourceLeaseFile {
  schemaVersion: 1;
  generations: Record<string, number>;
  leases: ZaicodeResourceLeaseRecord[];
}

export const DEFAULT_RESOURCE_LEASE_TTL_MS = 10 * 60_000;

export function canonicalResourceScopePath(raw: string): string | null {
  const text = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!text || text.startsWith("/") || /^[A-Za-z]:/.test(text)) return null;
  const parts: string[] = [];
  for (const part of text.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  if (parts.length === 0) return null;
  const canonical = parts.join("/");
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function canonicalWorkspaceIdentity(workspacePath: string): string {
  const res = resolve(workspacePath).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? res.toLowerCase() : res;
}

export function resourcePathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function isLeaseExpired(lease: ZaicodeResourceLeaseRecord, nowMs: number): boolean {
  const exp = Date.parse(lease.expiresAt);
  return Number.isFinite(exp) && Number.isFinite(nowMs) && nowMs >= exp;
}

function detectConflicts(
  incoming: { ownerId: string; laneKind: ZaicodeResourceLeaseLaneKind; readOnly: boolean; wholeWorkspace: boolean; writePaths: readonly string[] },
  active: readonly ZaicodeResourceLeaseRecord[],
): ZaicodeResourceLeaseConflict[] {
  const conflicts: ZaicodeResourceLeaseConflict[] = [];
  for (const other of active) {
    if (other.ownerId === incoming.ownerId) continue;
    const conflictLane =
      incoming.laneKind === "publication" || other.laneKind === "publication" || !(incoming.readOnly && other.readOnly);
    if (!conflictLane) continue;
    if (incoming.wholeWorkspace || other.wholeWorkspace) {
      conflicts.push({
        requestedOwnerId: incoming.ownerId, conflictingOwnerId: other.ownerId,
        conflictingLeaseId: other.leaseId, conflictingLaneKind: other.laneKind,
        requestedPath: incoming.wholeWorkspace ? "*" : (incoming.writePaths[0] ?? "*"),
        ownedPath: other.wholeWorkspace ? "*" : (other.writePaths[0] ?? "*"),
      });
      continue;
    }
    for (const mine of incoming.writePaths) {
      for (const theirs of other.writePaths) {
        if (resourcePathsOverlap(mine, theirs)) {
          conflicts.push({
            requestedOwnerId: incoming.ownerId, conflictingOwnerId: other.ownerId,
            conflictingLeaseId: other.leaseId, conflictingLaneKind: other.laneKind,
            requestedPath: mine, ownedPath: theirs,
          });
        }
      }
    }
  }
  return conflicts;
}

export class ZaicodeResourceLeaseManager {
  private readonly dirPath: string;
  private readonly filePath: string;
  private readonly lockPath: string;

  constructor(storeRoot: string) {
    this.dirPath = join(storeRoot, "_resource-leases");
    this.filePath = join(this.dirPath, "leases.json");
    this.lockPath = join(this.dirPath, "leases.lock");
  }

  private readUnlocked(): ResourceLeaseFile {
    if (!existsSync(this.filePath)) return { schemaVersion: 1, generations: {}, leases: [] };
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<ResourceLeaseFile>;
      if (raw.schemaVersion === 1 && Array.isArray(raw.leases) && raw.generations && typeof raw.generations === "object") {
        return {
          schemaVersion: 1,
          generations: { ...raw.generations },
          leases: raw.leases.map((item) => ({ ...item, writePaths: [...item.writePaths] })),
        };
      }
    } catch { /* fall through */ }
    return { schemaVersion: 1, generations: {}, leases: [] };
  }

  private writeUnlocked(data: ResourceLeaseFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const bounded: ResourceLeaseFile = {
      schemaVersion: 1,
      generations: data.generations,
      leases: [...data.leases.filter((l) => l.state !== "active").slice(-200), ...data.leases.filter((l) => l.state === "active")],
    };
    const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(bounded, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  private reapExpiredUnlocked(data: ResourceLeaseFile, nowMs: number): boolean {
    let changed = false;
    for (const lease of data.leases) {
      if (lease.state === "active" && isLeaseExpired(lease, nowMs)) {
        lease.state = "fenced";
        lease.fencedReason = "lease expired before heartbeat";
        data.generations[lease.canonicalWorkspace] = (data.generations[lease.canonicalWorkspace] ?? 0) + 1;
        changed = true;
      }
    }
    return changed;
  }

  private async withLock<T>(fn: () => T): Promise<T> {
    mkdirSync(this.dirPath, { recursive: true });
    return withFileLock(this.lockPath, async () => fn());
  }

  async acquire(request: ZaicodeResourceLeaseAcquireRequest): Promise<ZaicodeResourceLeaseAcquireResult> {
    const rejectedPaths: string[] = [];
    const canonicalPaths: string[] = [];
    for (const raw of request.writePaths ?? []) {
      const norm = canonicalResourceScopePath(raw);
      if (!norm) rejectedPaths.push(String(raw));
      else if (!canonicalPaths.includes(norm)) canonicalPaths.push(norm);
    }
    if (rejectedPaths.length > 0) {
      return {
        acquired: false, code: "INVALID_RESOURCE_PATH",
        reason: `refused non-canonical resource scope path(s): ${rejectedPaths.join(", ")}`,
        conflicts: [], rejectedPaths,
      };
    }
    const readOnly = request.readOnly === true;
    const wholeWorkspace = canonicalPaths.length === 0 && !readOnly;
    const canonicalWs = canonicalWorkspaceIdentity(request.workspacePath);
    const nowMs = Date.parse(request.nowIso);
    const expiresAt = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + (request.ttlMs ?? DEFAULT_RESOURCE_LEASE_TTL_MS)).toISOString();

    return this.withLock(() => {
      const data = this.readUnlocked();
      this.reapExpiredUnlocked(data, Number.isFinite(nowMs) ? nowMs : Date.now());
      const active = data.leases.filter((l) => l.state === "active" && l.canonicalWorkspace === canonicalWs);
      const conflicts = detectConflicts({ ownerId: request.ownerId, laneKind: request.laneKind, readOnly, wholeWorkspace, writePaths: canonicalPaths }, active);
      if (conflicts.length > 0) {
        this.writeUnlocked(data);
        const summary = conflicts.slice(0, 3).map((c) => `${c.requestedPath} conflicts with ${c.conflictingOwnerId} (${c.conflictingLaneKind}:${c.ownedPath})`).join("; ");
        return { acquired: false, code: "RESOURCE_CONFLICT", reason: `duplicate mutation/publication ownership refused: ${summary}`, conflicts, rejectedPaths: [] };
      }
      const existing = active.find((l) => l.ownerId === request.ownerId);
      if (existing) {
        existing.writePaths = canonicalPaths;
        existing.wholeWorkspace = wholeWorkspace;
        existing.readOnly = readOnly;
        existing.heartbeatAt = request.nowIso;
        existing.expiresAt = expiresAt;
        if (request.sessionId !== undefined) existing.sessionId = request.sessionId ?? null;
        if (request.ticketId !== undefined) existing.ticketId = request.ticketId ?? null;
        this.writeUnlocked(data);
        return { acquired: true, lease: { ...existing, writePaths: [...existing.writePaths] }, renewed: true };
      }
      const nextGen = (data.generations[canonicalWs] ?? 0) + 1;
      data.generations[canonicalWs] = nextGen;
      const lease: ZaicodeResourceLeaseRecord = {
        leaseId: `rlease-${randomUUID()}`, fencingGeneration: nextGen, ownerId: request.ownerId,
        laneKind: request.laneKind, workspaceKey: request.workspaceKey, workspacePath: request.workspacePath,
        canonicalWorkspace: canonicalWs, autopilotId: request.autopilotId ?? null, ticketId: request.ticketId ?? null,
        sessionId: request.sessionId ?? null, writePaths: canonicalPaths, wholeWorkspace, readOnly,
        acquiredAt: request.nowIso, heartbeatAt: request.nowIso, expiresAt, state: "active",
      };
      data.leases.push(lease);
      this.writeUnlocked(data);
      return { acquired: true, lease: { ...lease, writePaths: [...lease.writePaths] }, renewed: false };
    });
  }

  async replaceOwner(request: ZaicodeResourceLeaseReplaceRequest): Promise<{ fencedCount: number; result: ZaicodeResourceLeaseAcquireResult }> {
    const canonicalWs = canonicalWorkspaceIdentity(request.workspacePath);
    const fencedCount = await this.withLock(() => {
      const data = this.readUnlocked();
      let count = 0;
      for (const lease of data.leases) {
        if (lease.state !== "active" || lease.canonicalWorkspace !== canonicalWs) continue;
        if ((request.previousOwnerId && lease.ownerId === request.previousOwnerId) || (request.previousSessionId && lease.sessionId === request.previousSessionId)) {
          lease.state = "fenced";
          lease.fencedReason = request.reason;
          count += 1;
        }
      }
      if (count > 0) {
        data.generations[canonicalWs] = (data.generations[canonicalWs] ?? 0) + 1;
        this.writeUnlocked(data);
      }
      return count;
    });
    const result = await this.acquire({
      ownerId: request.newOwnerId, laneKind: request.laneKind, workspaceKey: request.workspaceKey,
      workspacePath: request.workspacePath, autopilotId: request.autopilotId, ticketId: request.ticketId,
      sessionId: request.newSessionId, writePaths: request.writePaths, readOnly: request.readOnly,
      nowIso: request.nowIso, ttlMs: request.ttlMs,
    });
    return { fencedCount, result };
  }

  async verifyOwnership(leaseId: string, ownerId: string, fencingGeneration: number, nowIso: string): Promise<{ valid: boolean; reason: string }> {
    const nowMs = Date.parse(nowIso);
    return this.withLock(() => {
      const data = this.readUnlocked();
      if (this.reapExpiredUnlocked(data, Number.isFinite(nowMs) ? nowMs : Date.now())) this.writeUnlocked(data);
      const lease = data.leases.find((l) => l.leaseId === leaseId);
      if (!lease) return { valid: false, reason: "lease not found" };
      if (lease.ownerId !== ownerId) return { valid: false, reason: "owner mismatch" };
      if (lease.fencingGeneration !== fencingGeneration) return { valid: false, reason: "fencing generation mismatch" };
      if (lease.state !== "active") return { valid: false, reason: `lease is ${lease.state}${lease.fencedReason ? ` (${lease.fencedReason})` : ""}` };
      return { valid: true, reason: "lease active and current" };
    });
  }

  async heartbeat(leaseId: string, ownerId: string, fencingGeneration: number, nowIso: string, ttlMs = DEFAULT_RESOURCE_LEASE_TTL_MS): Promise<{ ok: boolean; reason: string }> {
    const nowMs = Date.parse(nowIso);
    const expiresAt = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + ttlMs).toISOString();
    return this.withLock(() => {
      const data = this.readUnlocked();
      this.reapExpiredUnlocked(data, Number.isFinite(nowMs) ? nowMs : Date.now());
      const lease = data.leases.find((l) => l.leaseId === leaseId);
      if (!lease || lease.ownerId !== ownerId || lease.fencingGeneration !== fencingGeneration || lease.state !== "active") {
        this.writeUnlocked(data);
        return { ok: false, reason: "lease is no longer active for this owner/generation" };
      }
      lease.heartbeatAt = nowIso;
      lease.expiresAt = expiresAt;
      this.writeUnlocked(data);
      return { ok: true, reason: "heartbeat recorded" };
    });
  }

  async release(selector: { leaseId?: string; ownerId?: string; sessionId?: string; autopilotId?: string; workspacePath?: string }): Promise<number> {
    const canonicalWs = selector.workspacePath ? canonicalWorkspaceIdentity(selector.workspacePath) : null;
    return this.withLock(() => {
      const data = this.readUnlocked();
      let released = 0;
      for (const lease of data.leases) {
        if (lease.state !== "active") continue;
        if (selector.leaseId && lease.leaseId !== selector.leaseId) continue;
        if (selector.ownerId && lease.ownerId !== selector.ownerId) continue;
        if (selector.sessionId && lease.sessionId !== selector.sessionId) continue;
        if (selector.autopilotId && lease.autopilotId !== selector.autopilotId) continue;
        if (canonicalWs && lease.canonicalWorkspace !== canonicalWs) continue;
        lease.state = "released";
        released += 1;
      }
      if (released > 0) this.writeUnlocked(data);
      return released;
    });
  }

  activeScopesForWorkspace(workspacePath: string, nowIso: string): Record<string, string[]> {
    const canonicalWs = canonicalWorkspaceIdentity(workspacePath);
    const nowMs = Date.parse(nowIso);
    const scopes: Record<string, string[]> = {};
    for (const lease of this.readUnlocked().leases) {
      if (lease.state !== "active" || lease.canonicalWorkspace !== canonicalWs) continue;
      if (isLeaseExpired(lease, Number.isFinite(nowMs) ? nowMs : Date.now())) continue;
      if (lease.readOnly && lease.laneKind !== "publication") continue;
      if (lease.writePaths.length > 0) scopes[lease.ownerId] = [...lease.writePaths];
      else if (lease.wholeWorkspace) scopes[lease.ownerId] = [".saipen"];
    }
    return scopes;
  }

  listActive(workspacePath?: string, nowIso?: string): ZaicodeResourceLeaseRecord[] {
    const canonicalWs = workspacePath ? canonicalWorkspaceIdentity(workspacePath) : null;
    const nowMs = nowIso ? Date.parse(nowIso) : Date.now();
    return this.readUnlocked().leases
      .filter((l) => l.state === "active" && (!canonicalWs || l.canonicalWorkspace === canonicalWs) && !isLeaseExpired(l, Number.isFinite(nowMs) ? nowMs : Date.now()))
      .map((l) => ({ ...l, writePaths: [...l.writePaths] }));
  }
}
