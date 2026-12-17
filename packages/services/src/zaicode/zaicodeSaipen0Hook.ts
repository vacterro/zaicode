/**
 * SAIPEN 0.0.1 continuity bridge (`saipen hook claude` and `saipen brief`).
 *
 * ZAICODE runs its own sessions, not Claude Code, so it cannot rely on the
 * per-project `.claude/settings.local.json` hooks. It speaks the same adapter
 * protocol directly: one JSON payload on stdin (`hook_event_name`, `cwd`,
 * `session_id`, `prompt`) and the adapter's JSON answer on stdout. Feeding the
 * UserPromptSubmit event with every operator prompt is what puts the message
 * into the machine-local journal (`said.jsonl`) so a later bare `cc` recovers
 * it after CLEAR, a new session or an app restart (SAIHANDOFF XXVI §1).
 *
 * A missing binary, a non-zero exit or unparsable output is never success:
 * the caller gets `ok: false` with the reason, and must not report the
 * continuity feature as working.
 */
import { spawn } from "node:child_process";
import { resolveSaipen0Executable } from "./zaicodeSaipenV1.js";

export type Saipen0HookEvent = "SessionStart" | "UserPromptSubmit" | "Stop";

export interface Saipen0HookPayload {
  /** The ZAICODE session id; kept apart so one session cannot continue another's goal. */
  sessionId?: string;
  /** The operator's message verbatim; required for UserPromptSubmit. */
  prompt?: string;
}

export interface Saipen0HookOutput {
  decision?: string;
  reason?: string;
  systemMessage?: string;
  hookSpecificOutput?: {
    hookEventName?: string;
    additionalContext?: string;
  };
}

export interface Saipen0RunOptions {
  /** Explicit binary; otherwise resolveSaipen0Executable (SAIPEN0_HOME, ~/.saipen0 where it exists, else ~/.saipen). */
  exe?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Test hook: replace the process call (receives the stdin text). */
  run?: (exe: string, args: string[], cwd: string, stdin: string) => Promise<string>;
}

export type Saipen0HookResult =
  | { ok: true; output: Saipen0HookOutput | null; raw: string }
  | { ok: false; reason: string; output: null };

export type Saipen0BriefResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

function runDefault(
  exe: string,
  args: string[],
  cwd: string,
  stdin: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      child.kill();
      done(new Error(`timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => done(error));
    child.once("close", (code) => {
      if (code === 0) {
        done();
        return;
      }
      const detail = stderr.trim();
      done(new Error(`exited ${code ?? "unknown"}${detail ? `: ${detail}` : ""}`));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin, "utf8");
  });
}

function parseHookOutput(raw: string): Saipen0HookResult {
  const text = raw.trim();
  if (!text) return { ok: true, output: null, raw };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "saipen hook claude printed unparsable JSON", output: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "saipen hook claude printed no JSON object", output: null };
  }
  return { ok: true, output: parsed as Saipen0HookOutput, raw };
}

/**
 * Deliver one hook event to `<exe> hook claude`. An empty stdout is a valid
 * "nothing to say" answer (`output: null`): the hook is silent on a plain
 * project and on messages that are not shortcuts.
 */
export async function runSaipen0ClaudeHook(
  projectPath: string,
  event: Saipen0HookEvent,
  payload: Saipen0HookPayload = {},
  options: Saipen0RunOptions = {},
): Promise<Saipen0HookResult> {
  const exe =
    options.exe === undefined
      ? resolveSaipen0Executable({ env: options.env, platform: options.platform })
      : options.exe;
  if (!exe) return { ok: false, reason: "saipen 0.0.1 binary not found", output: null };

  const body: Record<string, string> = { hook_event_name: event, cwd: projectPath };
  if (payload.sessionId) body.session_id = payload.sessionId;
  if (payload.prompt !== undefined) body.prompt = payload.prompt;
  const stdin = JSON.stringify(body);

  let raw: string;
  try {
    raw = options.run
      ? await options.run(exe, ["hook", "claude"], projectPath, stdin)
      : await runDefault(exe, ["hook", "claude"], projectPath, stdin, options.timeoutMs ?? 15_000);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `saipen hook claude failed: ${detail}`, output: null };
  }
  return parseHookOutput(raw);
}

/**
 * The context a hook answer asks the host to put in front of the model:
 * `additionalContext` from any hook, or the `systemMessage` a Stop/UserPrompt
 * answer carries. Null when there is nothing to say.
 */
export function saipen0HookContext(output: Saipen0HookOutput | null): string | null {
  if (!output) return null;
  const context = output.hookSpecificOutput?.additionalContext;
  if (typeof context === "string" && context.trim()) return context;
  if (typeof output.systemMessage === "string" && output.systemMessage.trim()) {
    return output.systemMessage;
  }
  return null;
}

/**
 * The session brief (`saipen brief`): the one text SAIPEN puts in front of a
 * model at session start. Requires a 0.x store (`.saipen/` or `.saipen0/`); without one the CLI
 * fails, and that is reported rather than dressed up as an empty brief.
 */
export async function readSaipen0Brief(
  projectPath: string,
  options: Saipen0RunOptions = {},
): Promise<Saipen0BriefResult> {
  const exe =
    options.exe === undefined
      ? resolveSaipen0Executable({ env: options.env, platform: options.platform })
      : options.exe;
  if (!exe) return { ok: false, reason: "saipen 0.0.1 binary not found" };

  let output: string;
  try {
    output = options.run
      ? await options.run(exe, ["brief"], projectPath, "")
      : await runDefault(exe, ["brief"], projectPath, "", options.timeoutMs ?? 15_000);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `saipen brief failed: ${detail}` };
  }
  if (!output.trim()) return { ok: false, reason: "saipen brief printed nothing" };
  return { ok: true, text: output };
}
