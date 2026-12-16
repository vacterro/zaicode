/**
 * SAIPEN 0.0.1 snapshot reader: schema `saipen.v1` (SAIPEN docs/INTERFACE.md).
 *
 * The 8.x adapter parses `.saipen/STATE.md`, BOARD and LOG; 0.0.1 keeps the
 * same continuation inputs in ONE document printed by `saipen json`. This
 * module only reads that document and maps it to a continuation decision. It
 * never writes: writes go through the `saipen` CLI with `--goal <id>`, so a
 * replaced goal is refused by the engine rather than by a second opinion here.
 *
 * SAIPEN is optional. No binary, a failing binary, `present: false` or an
 * unparsable document is a plain project -- `absent` with the reason -- never
 * an error the Director has to handle specially. An unknown schema is refused
 * by name instead of guessed. `present: false` in a folder a 0.x store
 * governs is the binary's fault (an outdated build), and is named as such.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { saipenRebirthGoverns, saipenStoreProbeFromExists } from "@zcode/shared/node";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export const SAIPEN_V1_SCHEMA = "saipen.v1";

export interface SaipenV1Goal {
  id: string;
  status: string;
  /** Defaults to true when a writer omits it (the schema's default). */
  auto: boolean;
  objective: string;
  constraints: string[];
  acceptance: string[];
  blocked: string | null;
  closed: string | null;
  closedBy: string | null;
  evidence: string | null;
}

export interface SaipenV1Checkpoint {
  /** The goal this checkpoint belongs to; only that goal may use its `next`. */
  goal: string | null;
  updated: string;
  head: string;
  next: string;
  done: string[];
  notes: string[];
}

export interface SaipenV1MemoryEntry {
  id: string;
  title: string;
  kind: string;
  status: string;
  tags: string[];
  updated: string;
}

/** One registered SAIPEN 0.x task (`.saipen0/tasks/T<n>.md`). */
export interface SaipenV1Task {
  id: string;
  title: string;
  status: string;
  priority: number | null;
  after: string[];
  waitingOn: string[];
  accept: string[];
  progress: string | null;
  blocked: string | null;
  evidence: string | null;
  session: string | null;
  created: string;
  updated: string;
  closed: string | null;
  body: string;
}

export interface SaipenV1Snapshot {
  schema: string;
  version: string;
  present: boolean;
  root: string;
  goal: SaipenV1Goal | null;
  checkpoint: SaipenV1Checkpoint | null;
  memory: SaipenV1MemoryEntry[];
  checksConfigured: string[];
  evidence: { proof: string[]; problems: string[] };
  inbox: { pending: string[]; taken: string[] };
  /** Every registered task, done ones included; empty when the project has none. */
  tasks: SaipenV1Task[];
  /** The unfinished task ids in working order (SAIPEN computes it; the caller schedules). */
  taskOrder: string[];
}

/** Continuation decision, the same closed vocabulary ZAICODER's `v1.rs` uses. */
export type SaipenV1Decision =
  | { kind: "continuable"; goal: string; next: string; objective: string }
  | { kind: "waiting"; goal: string; reason: string }
  | { kind: "paused"; goal: string }
  | { kind: "done"; goal: string }
  | { kind: "no-goal" }
  | { kind: "absent"; reason?: string };

export type SaipenV1DecisionKind = SaipenV1Decision["kind"];

export type SaipenV1ParseResult =
  | { ok: true; snapshot: SaipenV1Snapshot }
  | { ok: false; reason: string };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseGoal(value: unknown): SaipenV1Goal | null {
  const raw = record(value);
  if (!raw) return null;
  if (typeof raw.id !== "string" || typeof raw.status !== "string") {
    throw new Error("goal needs a string id and status");
  }
  return {
    id: raw.id,
    status: raw.status,
    auto: raw.auto !== false,
    objective: text(raw.objective),
    constraints: texts(raw.constraints),
    acceptance: texts(raw.acceptance),
    blocked: textOrNull(raw.blocked),
    closed: textOrNull(raw.closed),
    closedBy: textOrNull(raw.closed_by),
    evidence: textOrNull(raw.evidence),
  };
}

function parseCheckpoint(value: unknown): SaipenV1Checkpoint | null {
  const raw = record(value);
  if (!raw) return null;
  return {
    goal: textOrNull(raw.goal),
    updated: text(raw.updated),
    head: text(raw.head),
    next: text(raw.next),
    done: texts(raw.done),
    notes: texts(raw.notes),
  };
}

function parseMemory(value: unknown): SaipenV1MemoryEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: SaipenV1MemoryEntry[] = [];
  for (const item of value) {
    const raw = record(item);
    if (!raw) continue;
    entries.push({
      id: text(raw.id),
      title: text(raw.title),
      kind: text(raw.kind),
      status: text(raw.status),
      tags: texts(raw.tags),
      updated: text(raw.updated),
    });
  }
  return entries;
}

function parseTasks(value: unknown): SaipenV1Task[] {
  if (!Array.isArray(value)) return [];
  const entries: SaipenV1Task[] = [];
  for (const item of value) {
    const raw = record(item);
    if (!raw) continue;
    entries.push({
      id: text(raw.id),
      title: text(raw.title),
      status: text(raw.status),
      priority: typeof raw.priority === "number" && Number.isFinite(raw.priority) ? raw.priority : null,
      after: texts(raw.after),
      waitingOn: texts(raw.waiting_on),
      accept: texts(raw.accept),
      progress: textOrNull(raw.progress),
      blocked: textOrNull(raw.blocked),
      evidence: textOrNull(raw.evidence),
      session: textOrNull(raw.session),
      created: text(raw.created),
      updated: text(raw.updated),
      closed: textOrNull(raw.closed),
      body: text(raw.body),
    });
  }
  return entries;
}

/**
 * Parse one `saipen json` document. Unknown fields are ignored (the schema
 * allows additions); a different schema is refused by name, never guessed.
 */
export function parseSaipenV1(input: string): SaipenV1ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(input ?? "").trim());
  } catch {
    return { ok: false, reason: "not a saipen.v1 snapshot: unparsable JSON" };
  }
  const raw = record(parsed);
  if (!raw) return { ok: false, reason: "not a saipen.v1 snapshot: not a JSON object" };
  const schema = text(raw.schema);
  if (schema !== SAIPEN_V1_SCHEMA) {
    return {
      ok: false,
      reason: `unsupported SAIPEN schema ${JSON.stringify(schema)} (this build reads ${SAIPEN_V1_SCHEMA})`,
    };
  }
  if (typeof raw.present !== "boolean") {
    return { ok: false, reason: "not a saipen.v1 snapshot: present is not a boolean" };
  }
  try {
    const evidence = record(raw.evidence);
    const inbox = record(raw.inbox);
    const goal = raw.present ? parseGoal(raw.goal) : null;
    if (raw.present && raw.goal != null && goal === null) {
      return { ok: false, reason: "not a saipen.v1 snapshot: goal is neither an object nor null" };
    }
    const checkpoint = raw.present ? parseCheckpoint(raw.checkpoint) : null;
    return {
      ok: true,
      snapshot: {
        schema,
        version: text(raw.version),
        present: raw.present,
        root: text(raw.root),
        goal,
        checkpoint,
        memory: raw.present ? parseMemory(raw.memory) : [],
        checksConfigured: raw.present ? texts(raw.checks_configured) : [],
        evidence: {
          proof: texts(evidence?.proof),
          problems: texts(evidence?.problems),
        },
        inbox: {
          pending: texts(inbox?.pending),
          taken: texts(inbox?.taken),
        },
        tasks: raw.present ? parseTasks(raw.tasks) : [],
        taskOrder: raw.present ? texts(raw.task_order) : [],
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `not a saipen.v1 snapshot: ${detail}` };
  }
}

/**
 * The checkpoint's next step, ONLY when it belongs to the snapshot's goal.
 * A checkpoint written by an older goal never becomes this goal's next step.
 */
export function saipenV1Next(snapshot: SaipenV1Snapshot): string {
  const goal = snapshot.goal;
  const checkpoint = snapshot.checkpoint;
  if (!goal || !checkpoint) return "";
  if (checkpoint.goal !== goal.id) return "";
  return checkpoint.next.trim();
}

/** First non-empty line of the objective, trimmed: the one-line Director label. */
export function saipenV1ObjectiveLine(goal: SaipenV1Goal): string {
  for (const line of goal.objective.split(/\r?\n/)) {
    const value = line.trim();
    if (value) return value;
  }
  return "";
}

export function decideSaipenV1(snapshot: SaipenV1Snapshot): SaipenV1Decision {
  if (!snapshot.present) return { kind: "absent" };
  const goal = snapshot.goal;
  if (!goal) return { kind: "no-goal" };
  switch (goal.status) {
    case "open":
      if (goal.auto) {
        return {
          kind: "continuable",
          goal: goal.id,
          next: saipenV1Next(snapshot),
          objective: saipenV1ObjectiveLine(goal),
        };
      }
      return { kind: "paused", goal: goal.id };
    case "blocked":
      return { kind: "waiting", goal: goal.id, reason: goal.blocked ?? "" };
    case "done":
      return { kind: "done", goal: goal.id };
    default:
      // A status this build does not know: do not drive it.
      return { kind: "paused", goal: goal.id };
  }
}

/** A SAIPEN 0.x store governs this folder: `.saipen/` marked `saipen-rebirth 1` or `.saipen0/`, here or above. */
export function hasSaipen0Store(
  workspacePath: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return saipenRebirthGoverns(workspacePath, exists === existsSync ? {} : { probe: saipenStoreProbeFromExists(exists) });
}

/**
 * The 0.0.1 binary, selected explicitly by its own path. The reference place
 * is `<SAIPEN0_HOME|~/.saipen0>/bin/saipen[.exe]`; a PATH hit is accepted only
 * under the native name (`saipen.exe`/`saipen`), never the 8.x `saipen.cmd`.
 */
export function resolveSaipen0Executable(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  home?: string;
} = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const name = platform === "win32" ? "saipen.exe" : "saipen";
  const configured = (env.SAIPEN0_HOME ?? "").trim();
  const home = (options.home ?? configured) || join(env.HOME || env.USERPROFILE || homedir(), ".saipen0");
  const local = join(home, "bin", name);
  if (exists(local)) return local;
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir.trim()) continue;
    const candidate = join(dir.trim(), name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export interface SaipenV1ReadOptions {
  /** Explicit executable; otherwise resolved by `resolveSaipen0Executable`. */
  exe?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Test hook: replace the `<exe> json` process call. */
  run?: (exe: string, args: string[], cwd: string) => Promise<string>;
}

export interface SaipenV1ReadResult {
  decision: SaipenV1Decision;
  /** Why the answer is `absent` (or the parse refusal), null on a good read. */
  reason: string | null;
  snapshot: SaipenV1Snapshot | null;
}

function runSaipenJsonDefault(exe: string, cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      ["json"],
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Run `<exe> json` in the project and decide. Any failure (no binary, non-zero
 * exit, timeout, unparsable output) is `absent` with the reason: the Director
 * then treats the project as a plain one and says why.
 */
export async function readSaipenV1(
  projectPath: string,
  options: SaipenV1ReadOptions = {},
): Promise<SaipenV1ReadResult> {
  const exe =
    options.exe === undefined
      ? resolveSaipen0Executable({ env: options.env, platform: options.platform })
      : options.exe;
  if (!exe) {
    return {
      decision: { kind: "absent", reason: "saipen 0.0.1 binary not found" },
      reason: "saipen 0.0.1 binary not found",
      snapshot: null,
    };
  }
  let stdout: string;
  try {
    stdout = options.run
      ? await options.run(exe, ["json"], projectPath)
      : await runSaipenJsonDefault(exe, projectPath, options.timeoutMs ?? 15_000);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const reason = `saipen json failed: ${detail}`;
    return { decision: { kind: "absent", reason }, reason, snapshot: null };
  }
  const parsed = parseSaipenV1(stdout);
  if (!parsed.ok) {
    return { decision: { kind: "absent", reason: parsed.reason }, reason: parsed.reason, snapshot: null };
  }
  if (!parsed.snapshot.present && hasSaipen0Store(projectPath)) {
    // The binary does not see the store this folder has: an earlier 0.0.1
    // build answers `present: false` for a canonical `.saipen/`. Say so
    // instead of reading the project as a plain one.
    const reason =
      `the SAIPEN binary at ${exe} does not see the 0.x store in ${projectPath}: ` +
      "an outdated or incompatible build (ZAICODE Doctor -Repair installs the pinned one)";
    return { decision: { kind: "absent", reason }, reason, snapshot: null };
  }
  const decision = decideSaipenV1(parsed.snapshot);
  return {
    decision,
    reason: decision.kind === "absent" ? (decision.reason ?? null) : null,
    snapshot: parsed.snapshot,
  };
}
