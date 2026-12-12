/**
 * T-815: the operator's SAIPEN switch. `.saipen/` stays on disk untouched while
 * SAIPEN is off, so switching it back on continues where it stopped.
 *
 * Precedence, the first one that says something wins:
 *   1. the session's own choice (on / off);
 *   2. the project's own choice (on / off);
 *   3. the app default, which is on until the operator changes it.
 * "inherit" means: no choice here, ask the next one down.
 *
 * Electron main owns the one file with this state. Windows change it through
 * main, the Host reads it there and mirrors it into the agent process. A turn
 * that is already running ends under the rules it began with.
 */
import { z } from "zod";

/** Session choices are never cleaned up by hand: keep the newest. */
export const ZAICODE_SAIPEN_SWITCH_MAX_SESSIONS = 500;

export const zaicodeSaipenChoiceSchema = z.enum(["inherit", "on", "off"]);
export type ZaicodeSaipenChoice = z.infer<typeof zaicodeSaipenChoiceSchema>;

export interface ZaicodeSaipenSwitch {
  /** What a project without a choice of its own gets. */
  byDefault: boolean;
  /** Keyed by `zaicodeSaipenProjectKey`; an absent project inherits. */
  projects: Record<string, boolean>;
  /** An absent session inherits from its project. */
  sessions: Record<string, boolean>;
}

/** What the Host mirrors into one workspace's agent process; `project` is already resolved. */
export const zaicodeSaipenSwitchMirrorSchema = z
  .object({ project: z.boolean(), sessions: z.record(z.string(), z.boolean()) })
  .strict();
export type ZaicodeSaipenSwitchMirror = z.infer<typeof zaicodeSaipenSwitchMirrorSchema>;

/** A window asks main for one change; main applies it to the file and answers with the new state. */
export const zaicodeSaipenSwitchChangeSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("app"), on: z.boolean() }).strict(),
  z
    .object({
      scope: z.literal("project"),
      workspaceKey: z.string().min(1).max(4096),
      choice: zaicodeSaipenChoiceSchema,
    })
    .strict(),
  z
    .object({
      scope: z.literal("session"),
      sessionId: z.string().min(1).max(512),
      choice: zaicodeSaipenChoiceSchema,
    })
    .strict(),
]);
export type ZaicodeSaipenSwitchChange = z.infer<typeof zaicodeSaipenSwitchChangeSchema>;

/** Why a `.saipen/` may not be removed from here. */
export type ZaicodeSaipenWipeRefusal =
  /** `.saipen` is a link or a junction: its content belongs to another folder. */
  | "link"
  /** The home folder or the SAIPEN installation itself: other projects depend on it. */
  | "shared"
  /** A SAIPEN command is writing right now. */
  | "busy";

/** What a wipe would remove, measured before the operator confirms it. */
export interface ZaicodeSaipenFolderInfo {
  identity: string;
  /** The exact folder, links in the project path resolved. */
  path: string;
  files: number;
  bytes: number;
  /** The folder is too big to count to the end; `files` and `bytes` are lower bounds. */
  partial: boolean;
  openTickets: number | null;
  refusal: ZaicodeSaipenWipeRefusal | null;
}

export const ZAICODE_SAIPEN_SWITCH_DEFAULT: ZaicodeSaipenSwitch = {
  byDefault: true,
  projects: {},
  sessions: {},
};

/** Windows paths reach us in either slash direction and any case; all name one project. */
export function zaicodeSaipenProjectKey(workspaceKey: string): string {
  const key = workspaceKey.trim().replace(/\\/g, "/").replace(/(?<!^|:)\/+$/, "");
  return /^([a-z]:\/|\/\/)/i.test(key) ? key.toLowerCase() : key;
}

export function normalizeZaicodeSaipenSwitch(raw: unknown): ZaicodeSaipenSwitch {
  const value = record(raw);
  const projects = booleans(value.projects)
    .filter(([key]) => key.trim())
    .map(([key, on]): [string, boolean] => [zaicodeSaipenProjectKey(key), on]);
  return {
    byDefault: value.byDefault !== false,
    projects: Object.fromEntries(projects),
    sessions: Object.fromEntries(
      booleans(value.sessions).slice(-ZAICODE_SAIPEN_SWITCH_MAX_SESSIONS),
    ),
  };
}

export function isZaicodeSaipenOn(
  state: ZaicodeSaipenSwitch,
  scope: { workspaceKey?: string | null; sessionId?: string | null },
): boolean {
  return (
    own(state.sessions, scope.sessionId) ??
    own(state.projects, scope.workspaceKey && zaicodeSaipenProjectKey(scope.workspaceKey)) ??
    state.byDefault
  );
}

/** The choice made at one level, as the menu shows it. */
export function zaicodeSaipenChoice(
  state: ZaicodeSaipenSwitch,
  target: { workspaceKey: string } | { sessionId: string },
): ZaicodeSaipenChoice {
  const on =
    "sessionId" in target
      ? own(state.sessions, target.sessionId)
      : own(state.projects, zaicodeSaipenProjectKey(target.workspaceKey));
  return on === undefined ? "inherit" : on ? "on" : "off";
}

export function applyZaicodeSaipenSwitchChange(
  state: ZaicodeSaipenSwitch,
  change: ZaicodeSaipenSwitchChange,
): ZaicodeSaipenSwitch {
  if (change.scope === "app") return { ...state, byDefault: change.on };
  if (change.scope === "project") {
    const key = zaicodeSaipenProjectKey(change.workspaceKey);
    return { ...state, projects: withChoice(state.projects, key, change.choice) };
  }
  const sessions = withChoice(state.sessions, change.sessionId, change.choice);
  return normalizeZaicodeSaipenSwitch({ ...state, sessions });
}

export function zaicodeSaipenSwitchMirror(
  state: ZaicodeSaipenSwitch,
  workspaceKey: string,
): ZaicodeSaipenSwitchMirror {
  return { project: isZaicodeSaipenOn(state, { workspaceKey }), sessions: state.sessions };
}

/** The changed entry goes last, so the oldest session choice is the one dropped at the limit. */
function withChoice(
  choices: Record<string, boolean>,
  key: string,
  choice: ZaicodeSaipenChoice,
): Record<string, boolean> {
  const next = { ...choices };
  delete next[key];
  if (choice !== "inherit") next[key] = choice === "on";
  return next;
}

function own(choices: Record<string, boolean>, key: string | null | undefined): boolean | undefined {
  return key && Object.hasOwn(choices, key) ? choices[key] : undefined;
}

function booleans(value: unknown): [string, boolean][] {
  return Object.entries(record(value)).filter(
    (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
