/**
 * SAIPEN 0.x snapshot: the document `saipen json` prints (schema `saipen.v1`,
 * SAIPEN docs/INTERFACE.md). It is the only thing ZAICODE reads about a
 * project's SAIPEN state: goal, checkpoint, tasks, memory titles, inbox,
 * evidence and the behavior profile. Browser-safe: the desktop host runs the
 * binary; every surface reads this shape.
 *
 * Reading never writes. Writes go through the `saipen` CLI with `--goal <id>`
 * (or, for the behavior profile, one key of one chosen `style.md`).
 */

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

/** One registered SAIPEN 0.x task (`<store>/tasks/T<n>.md`). */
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

/** The merged behavior profile (`style.md`): the user's file first, the project's over it key by key. */
export interface SaipenV1Style {
  sources: string[];
  implementation: string | null;
  communication: string | null;
  personality: string | null;
  principles: string[];
  replyLanguage: string | null;
  maxLines: number | null;
  voice: boolean;
  warnings: string[];
}

export interface SaipenV1Snapshot {
  schema: string;
  version: string;
  present: boolean;
  root: string;
  /** The store folder (`<root>/.saipen` or `<root>/.saipen0`); empty when the binary does not say. */
  store: string;
  /** canonical | parallel | transitional | both | ... ; empty when the binary does not say. */
  layout: string;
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
  /** null when no `style.md` exists. */
  style: SaipenV1Style | null;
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

function parseStyle(value: unknown): SaipenV1Style | null {
  const raw = record(value);
  if (!raw) return null;
  const maxLines = raw.max_lines;
  return {
    sources: texts(raw.sources),
    implementation: textOrNull(raw.implementation),
    communication: textOrNull(raw.communication),
    personality: textOrNull(raw.personality),
    principles: texts(raw.principles),
    replyLanguage: textOrNull(raw.reply_language),
    maxLines: typeof maxLines === "number" && Number.isFinite(maxLines) ? maxLines : null,
    voice: raw.voice === true,
    warnings: texts(raw.warnings),
  };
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
        store: text(raw.store),
        layout: text(raw.layout),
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
        style: parseStyle(raw.style),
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
export function saipenV1Next(snapshot: Pick<SaipenV1Snapshot, "goal" | "checkpoint">): string {
  const goal = snapshot.goal;
  const checkpoint = snapshot.checkpoint;
  if (!goal || !checkpoint) return "";
  if (checkpoint.goal !== goal.id) return "";
  return checkpoint.next.trim();
}

/** First non-empty line of the objective, trimmed: the one-line label. */
export function saipenV1ObjectiveLine(goal: Pick<SaipenV1Goal, "objective">): string {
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

/** The task SAIPEN would work on next: the first unfinished one in its order that is not waiting or blocked. */
export function saipenV1NextTask(snapshot: Pick<SaipenV1Snapshot, "tasks" | "taskOrder">): SaipenV1Task | null {
  const byId = new Map(snapshot.tasks.map((task) => [task.id, task]));
  for (const id of snapshot.taskOrder) {
    const task = byId.get(id);
    if (task && task.status === "todo" && task.waitingOn.length === 0) return task;
  }
  return null;
}

/** Task counts by SAIPEN status (`active` is the one being worked on). */
export function saipenV1TaskCounts(snapshot: Pick<SaipenV1Snapshot, "tasks">): {
  active: number;
  todo: number;
  blocked: number;
  done: number;
} {
  const counts = { active: 0, todo: 0, blocked: 0, done: 0 };
  for (const task of snapshot.tasks) {
    if (task.status === "active") counts.active += 1;
    else if (task.status === "blocked") counts.blocked += 1;
    else if (task.status === "done") counts.done += 1;
    else counts.todo += 1;
  }
  return counts;
}

/**
 * What the host answers for one project. `snapshot` null and `reason` null is
 * a plain project (no SAIPEN store here or above). `reason` set means SAIPEN
 * could not be read (no binary, a failing or outdated one): say it, never
 * pretend the project is plain or that SAIPEN answered.
 */
export interface ZaicodeSaipen0Read {
  snapshot: SaipenV1Snapshot | null;
  reason: string | null;
  /** Epoch ms of the read. */
  readAt: number;
}

/**
 * What the operator can do with a blocked goal from ZAICODE: `unblock` opens
 * it again (`saipen goal resume`), `done` closes it as the operator's decision
 * (`saipen goal done`).
 */
export type SaipenGoalAction = "unblock" | "done";

export interface ZaicodeSaipenGoalChange {
  projectPath: string;
  /** The goal the operator saw; SAIPEN refuses when another one replaced it. */
  goalId: string;
  action: SaipenGoalAction;
}

/** The style keys ZAICODE may set, with the values SAIPEN accepts (SAIPEN src/brief.rs `check_key`). */
export const SAIPEN_STYLE_CHOICES = {
  implementation: ["default", "minimal"],
  communication: ["normal", "light", "full", "ultra"],
  personality: ["none", "ded"],
} as const;

export const SAIPEN_STYLE_PRINCIPLES = ["rust-first", "quality-over-time", "evidence-first", "yagni-kiss"] as const;

export type SaipenStyleChoiceKey = keyof typeof SAIPEN_STYLE_CHOICES;
export type SaipenStyleKey = SaipenStyleChoiceKey | "principles" | "reply_language" | "max_lines";
/** The user's file (`<SAIPEN home>/style.md`) or the project's (`<store>/style.md`). */
export type SaipenStyleScope = "user" | "project";

export interface ZaicodeSaipenStyleChange {
  projectPath: string;
  scope: SaipenStyleScope;
  key: SaipenStyleKey;
  /** null removes the key from that file (the other layer, or SAIPEN's default, applies again). */
  value: string | null;
}

/** Whether SAIPEN accepts `value` for `key`; the reason when it does not. */
export function checkSaipenStyleValue(key: SaipenStyleKey, value: string): string | null {
  const trimmed = value.trim();
  if (key === "principles") {
    const unknown = trimmed
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part && !(SAIPEN_STYLE_PRINCIPLES as readonly string[]).includes(part));
    return unknown.length ? `unknown principle ${unknown.join(", ")}` : null;
  }
  if (key === "max_lines") return /^[1-9]\d*$/.test(trimmed) ? null : "max_lines must be a positive number";
  if (key === "reply_language") return /[\r\n]/.test(trimmed) || !trimmed ? "reply_language must be one line" : null;
  const allowed = SAIPEN_STYLE_CHOICES[key] as readonly string[];
  return allowed.includes(trimmed) ? null : `${key} must be one of ${allowed.join(", ")}`;
}

/**
 * Set (or remove, with null) one key in a `style.md` text's frontmatter and
 * keep everything else byte for byte: other keys, their order, the body.
 * A file without frontmatter gets one. Line endings follow the file.
 */
export function setSaipenStyleKeyInText(source: string, key: SaipenStyleKey, value: string | null): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.length ? source.split(/\r?\n/) : [];
  const line = value === null ? null : `${key}: ${value.trim()}`;
  const hasFrontmatter = lines[0]?.trim() === "---" && lines.slice(1).some((entry) => entry.trim() === "---");
  if (!hasFrontmatter) {
    if (line === null) return source;
    // The old text stays as the free voice body under the new frontmatter.
    return `---${eol}${line}${eol}---${eol}${source}`;
  }
  const end = lines.indexOf(lines.slice(1).find((entry) => entry.trim() === "---")!, 1);
  const keyPattern = new RegExp(`^\\s*${key}\\s*:`);
  const at = lines.findIndex((entry, index) => index > 0 && index < end && keyPattern.test(entry));
  if (at >= 0) {
    if (line === null) lines.splice(at, 1);
    else lines[at] = line;
  } else if (line !== null) {
    lines.splice(end, 0, line);
  }
  return lines.join(eol);
}
