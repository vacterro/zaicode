/**
 * Agent-action cues (Wave 3, part C).
 *
 * A cue names WHAT HAPPENED, never what was typed: the mapping reads the
 * tool's identity and the session's state, so a model that writes in Estonian
 * or Japanese gets the same cue as one that writes in English. Call sites emit
 * an event id and a context object; nothing here hard-codes a filename or an
 * effect.
 *
 * The gate matters as much as the mapping. An agent reading 500 small files
 * must not produce 500 clicks, but its failures, its completions and its
 * request for a human must never be swallowed: those bypass the limiter.
 */

/** The event ids this system can emit. They join the normal sound table. */
export const ZAICODE_ACTION_CUE_IDS = [
  "agent.reasoning.start",
  "agent.reasoning.end",
  "agent.read",
  "agent.search",
  "agent.edit",
  "agent.create",
  "agent.shell",
  "agent.tool",
  "agent.plan",
  "agent.response.start",
  "agent.response.end",
  "agent.attention",
  "agent.retry",
  "agent.failure",
  "agent.cancel",
] as const;

export type ZaicodeActionCueId = (typeof ZAICODE_ACTION_CUE_IDS)[number];

/** Cues that always get through: a completion or a problem is never noise. */
export const ZAICODE_ALWAYS_CUE_IDS: readonly ZaicodeActionCueId[] = [
  "agent.response.end",
  "agent.failure",
  "agent.cancel",
  "agent.attention",
];

/** Tool identity -> cue. Names come from the tool, never from the text around it. */
const TOOL_CUES: readonly { test: (tool: string, family: string) => boolean; cue: ZaicodeActionCueId }[] = [
  { test: (tool, family) => family === "file-read" || /^(Read|View|NotebookRead)$/i.test(tool), cue: "agent.read" },
  { test: (tool, family) => family === "search" || /^(Grep|Glob|WebFetch|WebSearch|LS|List)$/i.test(tool), cue: "agent.search" },
  { test: (tool, family) => family === "shell" || /^(Bash|Shell|PowerShell|Terminal)$/i.test(tool), cue: "agent.shell" },
  { test: (tool, family) => family === "plan-guidance" || /^(TodoWrite|TodoRead|UpdatePlan|ExitPlanMode)$/i.test(tool), cue: "agent.plan" },
  { test: (_tool, family) => family === "file-write", cue: "agent.edit" },
];

export interface ZaicodeToolCallIdentity {
  /** The tool's own name, e.g. `Read`, `Bash`. */
  name: string;
  /** The presentation family the renderer resolved to, e.g. `file-read`. */
  family?: string;
  /**
   * True when the write CREATED a file rather than changing an existing one.
   * It comes from the tool's structured result, never from its output text.
   */
  createdFile?: boolean;
}

export function zaicodeActionCueForToolCall(call: ZaicodeToolCallIdentity): ZaicodeActionCueId {
  const name = call.name ?? "";
  const family = call.family ?? "";
  for (const entry of TOOL_CUES) {
    if (entry.test(name, family)) {
      if (entry.cue === "agent.edit" && call.createdFile) return "agent.create";
      return entry.cue;
    }
  }
  return "agent.tool";
}

export interface ZaicodeReasoningState {
  streaming: boolean;
}

export function zaicodeActionCueForReasoning(state: ZaicodeReasoningState): ZaicodeActionCueId {
  return state.streaming ? "agent.reasoning.start" : "agent.reasoning.end";
}

/** Session phase -> the cue that matches, or null when nothing changed. */
export function zaicodeActionCueForSessionStatus(status: string, previous?: string): ZaicodeActionCueId | null {
  if (status === previous) return null;
  if (status === "permission_request" || status === "elicitation_request") return "agent.attention";
  if (status === "failed") return "agent.failure";
  if (status === "completed") return "agent.response.end";
  if (status === "feedback_update") return "agent.plan";
  return "agent.response.start";
}

export interface ZaicodeCueGateOptions {
  /** How long one event id stays quiet after it fires. */
  perEventWindowMs: number;
  /** Ceiling on noisy cues inside `burstWindowMs`, so 500 reads are not 500 sounds. */
  burstWindowMs: number;
  maxNoisyPerWindow: number;
  /** Cues that ignore every window above. */
  always?: readonly ZaicodeActionCueId[];
}

export const ZAICODE_DEFAULT_CUE_GATE: ZaicodeCueGateOptions = {
  perEventWindowMs: 1_200,
  burstWindowMs: 4_000,
  maxNoisyPerWindow: 3,
  always: ZAICODE_ALWAYS_CUE_IDS,
};

export interface ZaicodeCueGateMemory {
  lastAt: Record<string, number>;
  noisy: number[];
}

export function createZaicodeCueGateMemory(): ZaicodeCueGateMemory {
  return { lastAt: {}, noisy: [] };
}

/**
 * Whether a cue may sound now. Always-cues pass; a noisy cue needs its own
 * window free AND budget left in the burst. Pure: the caller owns the clock,
 * so a test can walk a whole agent turn in milliseconds.
 */
export function admitZaicodeActionCue(
  cue: ZaicodeActionCueId,
  now: number,
  memory: ZaicodeCueGateMemory,
  options: ZaicodeCueGateOptions = ZAICODE_DEFAULT_CUE_GATE,
): boolean {
  const always = options.always ?? ZAICODE_ALWAYS_CUE_IDS;
  const last = memory.lastAt[cue];
  memory.lastAt[cue] = now;
  if (always.includes(cue)) return true;
  if (last !== undefined && now - last < options.perEventWindowMs) return false;
  memory.noisy = memory.noisy.filter((at) => now - at < options.burstWindowMs);
  if (memory.noisy.length >= options.maxNoisyPerWindow) return false;
  memory.noisy.push(now);
  return true;
}

export interface ZaicodeActionCueDef {
  id: ZaicodeActionCueId;
  labelId: string;
  hintId: string;
  glyph: string;
  sound: string;
  enabled: boolean;
  gainDb: number;
}

/**
 * The rows the sound table gains. Grouped with the other Agent rows so they
 * appear in the same place as the existing agent cues -- this is an extension
 * of the catalog, not a second catalog.
 */
export const ZAICODE_ACTION_CUE_DEFS: readonly ZaicodeActionCueDef[] = [
  { id: "agent.reasoning.start", labelId: "zaicode.settings.soundEvent.agent.reasoning.start.label", hintId: "zaicode.settings.soundEvent.agent.reasoning.start.hint", glyph: "brain", sound: "default", enabled: false, gainDb: -6 },
  { id: "agent.reasoning.end", labelId: "zaicode.settings.soundEvent.agent.reasoning.end.label", hintId: "zaicode.settings.soundEvent.agent.reasoning.end.hint", glyph: "check", sound: "default", enabled: false, gainDb: -6 },
  { id: "agent.read", labelId: "zaicode.settings.soundEvent.agent.read.label", hintId: "zaicode.settings.soundEvent.agent.read.hint", glyph: "doc", sound: "default", enabled: false, gainDb: -8 },
  { id: "agent.search", labelId: "zaicode.settings.soundEvent.agent.search.label", hintId: "zaicode.settings.soundEvent.agent.search.hint", glyph: "search", sound: "default", enabled: false, gainDb: -8 },
  { id: "agent.edit", labelId: "zaicode.settings.soundEvent.agent.edit.label", hintId: "zaicode.settings.soundEvent.agent.edit.hint", glyph: "pencil", sound: "default", enabled: false, gainDb: -6 },
  { id: "agent.create", labelId: "zaicode.settings.soundEvent.agent.create.label", hintId: "zaicode.settings.soundEvent.agent.create.hint", glyph: "plus", sound: "default", enabled: true, gainDb: 0 },
  { id: "agent.shell", labelId: "zaicode.settings.soundEvent.agent.shell.label", hintId: "zaicode.settings.soundEvent.agent.shell.hint", glyph: "terminal", sound: "default", enabled: false, gainDb: -8 },
  { id: "agent.tool", labelId: "zaicode.settings.soundEvent.agent.tool.label", hintId: "zaicode.settings.soundEvent.agent.tool.hint", glyph: "dot", sound: "default", enabled: false, gainDb: -10 },
  { id: "agent.plan", labelId: "zaicode.settings.soundEvent.agent.plan.label", hintId: "zaicode.settings.soundEvent.agent.plan.hint", glyph: "list", sound: "default", enabled: false, gainDb: -6 },
  { id: "agent.response.start", labelId: "zaicode.settings.soundEvent.agent.response.start.label", hintId: "zaicode.settings.soundEvent.agent.response.start.hint", glyph: "arrow", sound: "default", enabled: false, gainDb: -8 },
  { id: "agent.response.end", labelId: "zaicode.settings.soundEvent.agent.response.end.label", hintId: "zaicode.settings.soundEvent.agent.response.end.hint", glyph: "check", sound: "default", enabled: true, gainDb: 0 },
  { id: "agent.attention", labelId: "zaicode.settings.soundEvent.agent.attention.label", hintId: "zaicode.settings.soundEvent.agent.attention.hint", glyph: "hand", sound: "default", enabled: true, gainDb: 0 },
  { id: "agent.retry", labelId: "zaicode.settings.soundEvent.agent.retry.label", hintId: "zaicode.settings.soundEvent.agent.retry.hint", glyph: "rotate", sound: "default", enabled: false, gainDb: -6 },
  { id: "agent.failure", labelId: "zaicode.settings.soundEvent.agent.failure.label", hintId: "zaicode.settings.soundEvent.agent.failure.hint", glyph: "cross", sound: "default", enabled: false, gainDb: 0 },
  { id: "agent.cancel", labelId: "zaicode.settings.soundEvent.agent.cancel.label", hintId: "zaicode.settings.soundEvent.agent.cancel.hint", glyph: "stop", sound: "default", enabled: false, gainDb: -6 },
];

/** The catalog rows, in the shape the sound table already stores. */
export function zaicodeActionCueEvents(): { id: string; group: "Agent"; labelId: string; hintId: string; glyph: string; sound: string; enabled: boolean; gainDb: number }[] {
  return ZAICODE_ACTION_CUE_DEFS.map((cue) => ({ ...cue, group: "Agent" as const }));
}
