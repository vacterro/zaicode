/**
 * Shared LIMISAW limits snapshot —— ZAICODE's read-only view of machine-wide
 * subscription quotas (CommandCode, OpenCode Go, and every other vendor the
 * producer already measures).
 *
 * The producer is LIMISAW; this module never polls a vendor, never touches a
 * credential and never mutates anything. It reads one bounded local JSON
 * document (`%LOCALAPPDATA%\SAI\Limits\snapshot.json`, schema
 * `sai.limits/snapshot/1`) and returns typed records.
 *
 * STANDALONE stays true: when the file is absent (LIMISAW not installed), the
 * answer is `{ state: "absent" }` — not an error, and not a reason to change
 * the provider list or routing. ZAICODE keeps its own model-provider path
 * exactly as it was.
 *
 * Identity is `source_id` from the document (a vendor account id or an opaque
 * key digest) or, when absent, the document's own `key`. Display names are
 * never identity: two accounts may both be called "vacuum34".
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SHARED_LIMITS_SCHEMA = "sai.limits/snapshot/1";
export const SHARED_LIMITS_PATH_ENV = "SAI_LIMITS_SNAPSHOT";
export const SHARED_LIMITS_MAX_BYTES = 8 * 1024 * 1024;

export interface SharedLimitsWindow {
  readonly key: string;
  readonly label: string;
  readonly group: string;
  readonly groupLabel: string;
  /** percent LEFT, 0..100; meaningful only when `available` */
  readonly remainingPercent: number | null;
  readonly available: boolean;
  readonly resetEpoch: number | null;
  readonly durationMinutes: number | null;
  readonly gatedBy: string | null;
  readonly assumedFull: boolean;
}

export interface SharedLimitsBalance {
  readonly id: string;
  readonly label: string;
  readonly value: number | null;
  readonly unit: string;
  readonly resetEpoch: number | null;
}

export interface SharedLimitsStatistic {
  readonly id: string;
  readonly label: string;
  readonly value: number | null;
  readonly unit: string;
}

export interface SharedLimitsAccount {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly name: string;
  readonly plan: string;
  /** stable, non-secret account identity */
  readonly stableId: string;
  /** typed producer status: OK / STALE / AUTH_REQUIRED / RATE_LIMITED / UNAVAILABLE / UNSUPPORTED / ERROR */
  readonly status: string;
  readonly ok: boolean;
  readonly carried: boolean;
  readonly error: string;
  readonly carriedNote: string;
  readonly windows: readonly SharedLimitsWindow[];
  readonly balances: readonly SharedLimitsBalance[];
  readonly statistics: readonly SharedLimitsStatistic[];
  readonly verifiedIdentity: boolean;
}

export type SharedLimitsReadResult =
  | {
      readonly state: "ok";
      readonly checkedAtEpoch: number | null;
      readonly producerVersion: string;
      readonly accounts: readonly SharedLimitsAccount[];
    }
  | { readonly state: "absent" }
  | { readonly state: "invalid"; readonly detail: string };

export interface SharedLimitsReadOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** explicit path, for tests and relocated producers */
  readonly path?: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

function clampedPercent(value: unknown): number | null {
  const n = numberOrNull(value);
  if (n === null) return null;
  return Math.max(0, Math.min(100, n));
}

/** The producer's output path, or an explicit override for tests. */
export function resolveSharedLimitsPath(options: SharedLimitsReadOptions = {}): string {
  const override = text(options.env?.[SHARED_LIMITS_PATH_ENV]);
  if (override) return override;
  if (options.path) return options.path;
  const base = text(options.env?.LOCALAPPDATA)
    || text(process.env.LOCALAPPDATA)
    || join(text(process.env.USERPROFILE) || ".", "AppData", "Local");
  return join(base, "SAI", "Limits", "snapshot.json");
}

function windowRecord(raw: unknown): SharedLimitsWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const key = text(row.key);
  if (!key) return null;
  const available = row.available === true;
  return {
    key,
    label: text(row.label),
    group: text(row.group),
    groupLabel: text(row.group_label),
    remainingPercent: available ? clampedPercent(row.remaining) : null,
    available,
    resetEpoch: numberOrNull(row.reset_epoch),
    durationMinutes: numberOrNull(row.duration_minutes),
    gatedBy: text(row.gated_by) || null,
    assumedFull: row.assumed_full === true,
  };
}

function balanceRecord(raw: unknown): SharedLimitsBalance | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = text(row.id);
  if (!id) return null;
  return {
    id,
    label: text(row.label),
    value: row.available === false ? null : numberOrNull(row.value),
    unit: text(row.unit),
    resetEpoch: numberOrNull(row.reset_epoch),
  };
}

function statisticRecord(raw: unknown): SharedLimitsStatistic | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = text(row.id);
  if (!id) return null;
  return {
    id,
    label: text(row.label),
    value: numberOrNull(row.value),
    unit: text(row.unit),
  };
}

function accountRecord(raw: unknown): SharedLimitsAccount | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const providerId = text(row.provider);
  const stableId = text(row.source_id) || text(row.key);
  if (!providerId || !stableId) return null;
  const windows = (Array.isArray(row.windows) ? row.windows : [])
    .map(windowRecord)
    .filter((w): w is SharedLimitsWindow => w !== null);
  const balances = (Array.isArray(row.balances) ? row.balances : [])
    .map(balanceRecord)
    .filter((b): b is SharedLimitsBalance => b !== null);
  const statistics = (Array.isArray(row.statistics) ? row.statistics : [])
    .map(statisticRecord)
    .filter((s): s is SharedLimitsStatistic => s !== null);
  return {
    providerId,
    providerLabel: text(row.provider_label) || providerId,
    name: text(row.name) || text(row.provider_label) || providerId,
    plan: text(row.plan),
    stableId,
    status: text(row.status),
    ok: row.ok === true,
    carried: row.carried === true,
    error: text(row.error),
    carriedNote: text(row.carried_note),
    windows,
    balances,
    statistics,
    verifiedIdentity: text(row.verified_identity).length > 0,
  };
}

/**
 * Read and validate the producer's document. Never throws for a missing or
 * broken file: the caller gets a typed state instead of an exception it would
 * have to guess about.
 */
export function readSharedLimitsSnapshot(
  options: SharedLimitsReadOptions = {},
): SharedLimitsReadResult {
  const path = resolveSharedLimitsPath(options);
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "absent" };
    return { state: "invalid", detail: code || "unreadable" };
  }
  if (raw.byteLength > SHARED_LIMITS_MAX_BYTES) {
    return { state: "invalid", detail: "snapshot_too_large" };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw.toString("utf8"));
  } catch {
    return { state: "invalid", detail: "malformed_json" };
  }
  if (!doc || typeof doc !== "object") return { state: "invalid", detail: "not_an_object" };
  const root = doc as Record<string, unknown>;
  if (text(root.schema) !== SHARED_LIMITS_SCHEMA) {
    return { state: "invalid", detail: "schema_mismatch" };
  }
  const accounts = (Array.isArray(root.accounts) ? root.accounts : [])
    .map(accountRecord)
    .filter((a): a is SharedLimitsAccount => a !== null);
  return {
    state: "ok",
    checkedAtEpoch: numberOrNull(root.checked_at_epoch),
    producerVersion: text(root.producer_version),
    accounts,
  };
}

/** Accounts one vendor published, in document order. */
export function sharedLimitsForProvider(
  snapshot: SharedLimitsReadResult,
  providerId: string,
): readonly SharedLimitsAccount[] {
  if (snapshot.state !== "ok") return [];
  const wanted = providerId.trim();
  if (!wanted) return [];
  return snapshot.accounts.filter((a) => a.providerId === wanted);
}

/**
 * The compact line the operator asked for:
 * `OpenCode Go 5h 34% | Week 13% | Month 6%`.
 *
 * Only AVAILABLE windows appear; an unavailable window is omitted rather than
 * printed as 0%. `five_hour`/`weekly`/`monthly` get short labels, other keys
 * keep the producer's own label.
 */
export function formatSharedLimitsLine(account: SharedLimitsAccount): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const window of account.windows) {
    if (!window.available || window.remainingPercent === null) continue;
    const key = window.group ? `${window.group}/${window.key}` : window.key;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = window.key === "five_hour" ? "5h"
      : window.key === "weekly" ? "Week"
      : window.key === "monthly" ? "Month"
      : (window.label || window.key);
    parts.push(`${label} ${Math.round(window.remainingPercent)}%`);
  }
  const name = account.plan ? `${account.name} (${account.plan})` : account.name;
  return parts.length > 0 ? `${name} ${parts.join(" | ")}` : name;
}
