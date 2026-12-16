// T-295 (SRC-208): whose continuation a recognized `cc`/STEP actually is.
//
// One token, two possible owners. The ZAICODE session goal machinery this host
// already owns is one of them; the SAIPEN project's canonical continuation
// boundary (`saipen continue --json`) is the other. T-284 admitted every
// recognized token into the first one only, so a SAIPEN project whose session
// had no goal row -- or a completed one -- answered the operator's `cc` with
// `guard.recognizedContinueWithoutGoal` / `guard.recognizedContinueGoalComplete`.
// The unrelated local goal decided a project-domain command.
//
// This module is the single decision point and the thin launcher port:
//
// 1. A continuable session goal owns the command; the T-284 route is unchanged.
// 2. Otherwise `.saipen/` in the project root makes the SAIPEN project the
//    candidate owner -- and the DIRECTORY grants nothing by itself. The
//    launcher's own answer is the authority: an actionable continuation is
//    passed to existing Core execution admission, anything else is refused with the launcher's
//    real disposition instead of a goal-domain error.
// 3. Neither owner -> an explicit refusal. Never a model turn (T-284 rule 1).
//
// Nothing here mints operator authority: admission has already classified the
// provenance (T-283) before this module is reached, and the launcher child
// process preserves declared carriers. Only classified real-user submissions
// supply operatorText for a fresh request-local file; automatic/model calls
// declare no new carrier.
import { managedSuiteFromEnv, resolveSaipenLauncher, saipenChildEnvironment } from "@zcode/shared/node";
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { applyWindowsPythonNoWindowEnv } from "@zcode/adapters";
import { isRuntimeGeneratedGoalContinuationText } from "@zcode/shared";
import type { ZaicodeOperatorIngressState } from "@zcode/shared/zaicode-operator-ingress";
import { buildSaipenContinueChildEnv } from "./continue-carrier.js";
import { attemptOperatorIngress, type OperatorIngressAttempt } from "./operator-ingress.js";

/** The SAIPEN project memory directory: the cheap probe, never the authority. */
export const SAIPEN_PROJECT_MEMORY_DIR = ".saipen";

/** The optional operator-ingress hook: bounded tightly, never the authority. */
export const SAIPEN_CONTINUE_TIMEOUT_MS = 15_000;
/**
 * The launcher's own work budget. `saipen continue --json` is a real engine
 * run: on a large project it may compute a tree fingerprint or wait behind a
 * sibling engine operation for minutes. A 15s cap there killed legitimate
 * continuations and paused the queue with `guard.recognizedContinueSaipenTimeout`.
 */
export const SAIPEN_LAUNCHER_TIMEOUT_MS = 300_000;
export const SAIPEN_LAUNCHER_TIMEOUT_ENV = "ZCODE_SAIPEN_LAUNCHER_TIMEOUT_MS";
export const SAIPEN_LAUNCHER_TIMEOUT_MIN_MS = SAIPEN_CONTINUE_TIMEOUT_MS;
export const SAIPEN_LAUNCHER_TIMEOUT_MAX_MS = 900_000;
export const SAIPEN_CONTINUE_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

/**
 * Effective launcher budget: an explicit caller override wins, then a positive
 * integer in the environment, clamped to [15s, 15min]; anything else is the
 * production default. The ingress hook keeps its own tight constant.
 */
export function resolveSaipenLauncherTimeoutMs(
  env: NodeJS.ProcessEnv,
  explicitTimeoutMs?: number,
): number {
  if (
    explicitTimeoutMs !== undefined &&
    Number.isFinite(explicitTimeoutMs) &&
    explicitTimeoutMs > 0
  ) {
    return explicitTimeoutMs;
  }
  const raw = env[SAIPEN_LAUNCHER_TIMEOUT_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return SAIPEN_LAUNCHER_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return SAIPEN_LAUNCHER_TIMEOUT_MS;
  return Math.min(
    SAIPEN_LAUNCHER_TIMEOUT_MAX_MS,
    Math.max(SAIPEN_LAUNCHER_TIMEOUT_MIN_MS, value),
  );
}

/** Exactly one owner per recognized command. */
export type ContinueOwner = "zaicode-goal" | "saipen-project" | "none";

/**
 * The launcher's own disposition, read from its `--json` answer. `ok` is the
 * launcher's verdict; `action`/`ticket` are what it routed to; `detail` is its
 * verbatim refusal reason when it has no eligible continuation.
 *
 * `receipt` is the operator-visible half: an authoritative SAIPEN REFUSAL is not
 * an unavailable launcher (T-295). A refusal that only the operator can clear
 * keeps `operatorActionDue` plus the launcher's own resume instruction, so the
 * side panel can say "safety valve reached -- run cc"; a tripped valve keeps
 * `safetyValveTripped`; the raw launcher code/remediation/exit status survive
 * verbatim in the fields below.
 */
export interface SaipenContinueAnswer {
  ok: boolean;
  receipt: "accepted" | "refused";
  action: string | null;
  /** The exact owner document returned by the router for this action. */
  loadPath?: string | null;
  ticket: string | null;
  detail: string;
  /** SAIPEN's own diagnostic code (`RECONCILE_REAUTH_REQUIRED`), verbatim. */
  code: string | null;
  /** SAIPEN's discriminator: a tripped valve is not an operator decision. */
  remediation: "SAFETY_VALVE_TRIPPED" | "OPERATOR_DECISION" | null;
  /** SAIPEN's resume instruction (`next_action`), the operator's actual next step. */
  nextAction: string | null;
  /** SAIPEN says only the operator can clear this (`operator_action_due`). */
  operatorActionDue: boolean;
  /** The goal safety valve is at/over its admission cap (`safety_valve_tripped`). */
  safetyValveTripped: boolean;
  /** SAIPEN's own next command, e.g. `saipen start --file <carrier path>`. */
  canonicalNextCommand: string | null;
  /** Terminal refusal with no automated repair command available. */
  terminal?: boolean;
  /** Repair status when emitted by the gate, e.g. REPAIR_AVAILABLE. */
  repairStatus?: string | null;
  /** The child's exit status, preserved even on an accepted receipt. */
  exitStatus: number | null;
  /** An `ok:true` receipt on a nonzero exit: the two halves of the answer disagree. */
  contradictory?: boolean;
  /**
   * T-415: which ingress state this command crossed. `null` when the command
   * never reached the ingress boundary (no operator text, no session).
   */
  ingressState: ZaicodeOperatorIngressState | null;
  /** The ingress boundary's own words, verbatim, when it refused. */
  ingressDetail: string | null;
  /** The broker sealed an operator origin for this event. */
  ingressSealed: boolean;
  /**
   * T-415: the ingress envelope was DELIVERED to SAIPEN. `false` means the
   * trusted channel broke (no hook, no broker, stale runtime) and the command
   * therefore ran WITHOUT operator provenance -- the distinction the operator
   * needs, because a delivered-but-refused command and an undeliverable one
   * fail for different reasons.
   */
  ingressDelivered: boolean;
  /** T-442: the exact broker seal stage. */
  ingressSealStage?: string | null;
  /** T-442: the exact broker seal code. */
  ingressSealCode?: string | null;
}

/** The canonical boundary is not reachable (no launcher, timeout, bad answer). */
export class SaipenContinueUnavailableError extends Error {
  constructor(
    message: string,
    readonly code:
      | "SAIPEN_LAUNCHER_UNAVAILABLE"
      | "SAIPEN_LAUNCHER_FAILED"
      | "SAIPEN_LAUNCHER_TIMEOUT"
      | "SAIPEN_LAUNCHER_UNREADABLE_ANSWER",
    readonly diagnostics?: {
      exitStatus?: number | null;
      stdoutExcerpt?: string;
      stderrExcerpt?: string;
      launcherPath?: string | null;
      elapsedMs?: number;
      correlationId?: string;
    },
  ) {
    super(message);
    this.name = "SaipenContinueUnavailableError";
  }
}

/**
 * Does this project carry SAIPEN 8.x memory? Necessary, never sufficient.
 * A project with a SAIPEN 0.0.1 store (`.saipen0/`) is not an 8.x project:
 * the retired protocol must not drive it, even when an old `.saipen/` folder
 * is still lying beside the 0.x store.
 */
export function hasSaipenProjectMemory(workspacePath: string): boolean {
  if (!workspacePath) return false;
  try {
    if (existsSync(join(workspacePath, ".saipen0"))) return false;
    return existsSync(join(workspacePath, SAIPEN_PROJECT_MEMORY_DIR));
  } catch {
    return false;
  }
}

/**
 * Does this project carry a SAIPEN 0.0.1 store (`.saipen0/`)? Then its bare
 * `cc` belongs to the 0.x hooks (`saipen hook claude`): UserPromptSubmit
 * authorizes it and Stop carries the work, so the host delivers it verbatim
 * (SAIHANDOFF XXVIII addendum 5). A store is a directory; a stray file of that
 * name is not one.
 */
export function hasSaipen0Store(workspacePath: string): boolean {
  if (!workspacePath) return false;
  try {
    return statSync(join(workspacePath, ".saipen0")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Deterministic domain selection, in this order and no other:
 *
 * 1. `sessionGoalContinuable` -> the session goal owns it (T-284 preserved).
 * 2. otherwise a SAIPEN project -> the project boundary owns it.
 * 3. otherwise -> no owner: refuse explicitly.
 *
 * A complete or absent session goal never makes a project-domain command
 * "without a goal" or "complete" — that is exactly the mislabelling T-295 fixes.
 */
export function resolveContinueOwner(input: {
  sessionGoalContinuable: boolean;
  saipenProject: boolean;
}): ContinueOwner {
  if (input.sessionGoalContinuable) return "zaicode-goal";
  return input.saipenProject ? "saipen-project" : "none";
}

/** A goal row that this host can really continue (absent/complete/limited/paused cannot). */
export function isSessionGoalContinuable(target: { status?: string | null } | null | undefined): boolean {
  if (!target) return false;
  return target.status === "active";
}

/** SAIPEN_HOME from the environment, else the project's own STATE.md. */
export function resolveSaipenHome(
  projectPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  // A managed suite carries SAIPEN 0.x only: it has no 8.x home.
  if (managedSuiteFromEnv(env)) return null;
  const fromEnv = env.SAIPEN_HOME?.trim();
  if (fromEnv) return fromEnv;
  try {
    const state = readFileSync(join(projectPath, SAIPEN_PROJECT_MEMORY_DIR, "STATE.md"), "utf8");
    const match = /^saipen_home:\s*"?([^"\r\n]+)"?\s*$/m.exec(state);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

export { resolveSaipenLauncher };

/**
 * The launcher's `--json` answer, or a typed failure; never a fabricated verdict.
 *
 * A canonical SAIPEN receipt must carry a boolean `ok` (`Result.to_dict()` always
 * does); anything else is unreadable. The verdict is authoritative on BOTH exit
 * paths: SAIPEN returns a valid JSON refusal with a NONZERO exit, so the exit
 * code is preserved and never by itself turned into an unavailable launcher. A
 * nonzero exit with an `ok:true` receipt is a contradiction -- the process failed,
 * so it authorized nothing -- and is surfaced as a refusal with its exit status,
 * never as a silent continuation.
 */
export function parseSaipenContinueAnswer(
  stdout: string,
  exitStatus: number | null = null,
  ingress: OperatorIngressAttempt | null = null,
): SaipenContinueAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new SaipenContinueUnavailableError(
      "the SAIPEN launcher did not answer with JSON",
      "SAIPEN_LAUNCHER_UNREADABLE_ANSWER",
      {
        exitStatus,
        stdoutExcerpt: stdout.slice(0, 500).trim(),
      },
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new SaipenContinueUnavailableError(
      "the SAIPEN launcher answered with a non-object",
      "SAIPEN_LAUNCHER_UNREADABLE_ANSWER",
      {
        exitStatus,
        stdoutExcerpt: stdout.slice(0, 500).trim(),
      },
    );
  }
  const answer = parsed as Record<string, unknown>;
  if (typeof answer.ok !== "boolean") {
    throw new SaipenContinueUnavailableError(
      "the SAIPEN launcher answered without a canonical `ok` verdict",
      "SAIPEN_LAUNCHER_UNREADABLE_ANSWER",
      {
        exitStatus,
        stdoutExcerpt: stdout.slice(0, 500).trim(),
      },
    );
  }
  const text = (key: string): string | null => {
    const value = answer[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  };
  const code = text("code");
  const remediation = text("remediation");
  const rawDetail = text("detail") ?? text("message");
  const nextAction = text("next_action");
  // Never an invented continuation: only an exit 0 with the launcher's own `ok`
  // admits. A refusal on exit 0 is as authoritative as one on exit 1.
  const ok = exitStatus === 0 && answer.ok === true;
  const detail = [code, rawDetail, nextAction].filter(Boolean).join(" — ");
  // A nonzero exit with an ok:true receipt is a contradiction -- the process failed,
  // so it authorized nothing.
  const isContradiction = exitStatus !== 0 && answer.ok === true;
  const rawAction = isContradiction ? null : (text("action") ?? text("canonical_next_command"));
  const loadPath = isContradiction ? null : text("load_path");
  const ticket = isContradiction ? null : text("ticket");
  return {
    ok,
    receipt: ok ? "accepted" : "refused",
    action: rawAction,
    loadPath,
    ticket,
    detail: isContradiction
      ? `the SAIPEN launcher exited ${exitStatus ?? "without a status"} after an accepted receipt${detail ? `: ${detail}` : ""}`
      : detail || (ok ? "" : "the SAIPEN launcher refused without a reason"),
    code,
    remediation:
      remediation === "SAFETY_VALVE_TRIPPED" || remediation === "OPERATOR_DECISION"
        ? remediation
        : null,
    nextAction,
    operatorActionDue: answer.operator_action_due === true,
    safetyValveTripped: answer.safety_valve_tripped === true,
    canonicalNextCommand: text("canonical_next_command"),
    terminal: answer.terminal === true,
    repairStatus: text("repair_status"),
    exitStatus,
    contradictory: isContradiction,
    ingressState: ingress ? ingress.state : null,
    ingressDetail: ingress ? ingress.detail : null,
    ingressSealed: ingress ? ingress.sealed : false,
    ingressDelivered: ingress ? ingress.delivered : false,
    ingressSealStage: ingress?.sealStage ?? null,
    ingressSealCode: ingress?.sealCode ?? null,
  };
}

interface LauncherOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/**
 * Capture the child's result and classify it LATER. A nonzero exit is not a
 * verdict on its own: SAIPEN answers a real refusal with valid canonical JSON
 * on stdout and exit 1, so the result is handed to the receipt parser instead of
 * being turned straight into an unavailable launcher (the T-295 misclass).
 */
function runLauncherProcess(
  launcher: string,
  args: string[],
  projectPath: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<LauncherOutcome> {
  if (/["%\r\n]/.test(launcher) || /["%\r\n]/.test(projectPath)) {
    return Promise.reject(
      new SaipenContinueUnavailableError(
        "the SAIPEN launcher path cannot be passed to the shell safely",
        "SAIPEN_LAUNCHER_UNAVAILABLE",
      ),
    );
  }
  const isWindows = process.platform === "win32";
  const childEnv: NodeJS.ProcessEnv = { ...saipenChildEnvironment(env) };
  applyWindowsPythonNoWindowEnv(childEnv);
  // A `.cmd` launcher is a shell script: Node refuses to start one directly
  // (shell-injection hardening), so cmd.exe gets it as its own argv entry and
  // quotes the path itself. Building the command line by hand both lost the
  // quoting and escaped it wrongly.
  const child =
    isWindows && launcher.toLowerCase().endsWith(".cmd")
      ? spawn(process.env.ComSpec?.trim() || "cmd.exe", ["/d", "/c", launcher, ...args], {
          cwd: projectPath,
          env: childEnv,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(launcher, args, {
          cwd: projectPath,
          env: childEnv,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

  return new Promise<LauncherOutcome>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error: Error | null, value?: LauncherOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      // Reject first: the caller's budget promises the WAIT, not the kill.
      // Killing synchronously here (taskkill via execSync) blocked the event
      // loop for seconds on a loaded machine, so a 1s budget surfaced as ~11s.
      finish(
        new SaipenContinueUnavailableError(
          `the SAIPEN launcher did not answer within ${timeoutMs}ms`,
          "SAIPEN_LAUNCHER_TIMEOUT",
          {
            launcherPath: launcher,
            elapsedMs: timeoutMs,
          },
        ),
      );
      if (isWindows && child.pid) {
        execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => {
          // Best effort: a launcher that already exited needs no kill.
        });
      } else {
        child.kill();
      }
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < SAIPEN_CONTINUE_MAX_OUTPUT_BYTES) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < SAIPEN_CONTINUE_MAX_OUTPUT_BYTES) stderr += chunk;
    });
    child.on("error", (error) =>
      finish(
        new SaipenContinueUnavailableError(
          `the SAIPEN launcher could not be started: ${error.message}`,
          "SAIPEN_LAUNCHER_FAILED",
          {
            launcherPath: launcher,
          },
        ),
      ),
    );
    // Capture first: the exit status and both streams survive together so the
    // classification step can read a canonical refusal on a nonzero exit.
    child.on("close", (code) => finish(null, { stdout, stderr, exitCode: code }));
  });
}

/**
 * The default trusted boundary: `saipen continue --json` in the project root.
 *
 * The child environment is derived from this process's environment, so a carrier
 * the session was LAUNCHED with (`SAIPEN_TASK_SHA256`, `SAIPEN_TASK_FILE`)
 * reaches the launcher untouched. Only a REAL operator submission supplies
 * `operatorText`, and it then declares its own exact bytes as the carrier -- a
 * model turn or an automatic continuation declares nothing.
 *
 * T-415: before the launcher runs, the operator's own bytes are handed to the
 * ingress boundary. The launch carrier alone proves PAYLOAD FIDELITY; the
 * engine grants OPERATOR AUTHORITY only for an envelope the broker sealed. The
 * attempt is optional by design: with no installed hook the command still runs,
 * it simply carries no operator authority, and the answer says which state the
 * ingress is in. The launcher is never blocked by a missing broker.
 */
export async function runSaipenContinueLauncher(
  projectPath: string,
  options: {
    env?: NodeJS.ProcessEnv;
    /** Explicit budget for both halves (tests/callers); otherwise env/default. */
    timeoutMs?: number;
    /** The operator's verbatim submitted text; never model output. */
    operatorText?: string;
    /** The delivering session's name; SAIPEN binds an envelope to it. */
    sessionId?: string | null;
    /** The operator's own submission id; the envelope's delivery identity. */
    messageId?: string | null;
    /**
     * T-749: the admission-classified provenance. A carrier/seal is only ever
     * created for `real_user` + `humanAuthored`; a runtime-generated goal
     * continuation is refused even if some upstream producer mislabelled it.
     */
    provenance?: { origin?: string | null; humanAuthored?: boolean | null } | null;
  } = {},
): Promise<SaipenContinueAnswer> {
  const env = options.env ?? process.env;
  const launcher = resolveSaipenLauncher(resolveSaipenHome(projectPath, env), process.platform, env);
  if (!launcher) {
    throw new SaipenContinueUnavailableError(
      "no SAIPEN launcher resolved: set SAIPEN_HOME or initialize .saipen/ with saipen_home",
      "SAIPEN_LAUNCHER_UNAVAILABLE",
    );
  }
  const operatorText = typeof options.operatorText === "string" ? options.operatorText.trim() : "";
  const sessionId = options.sessionId ?? null;
  // T-749: only proven operator origin may declare bytes. The 2026-12-06
  // incident sealed a runtime goal-continuation wrapper as operator origin
  // (declared digest 76ab5a3f), then blocked every real start with it.
  const sealableOperatorText =
    operatorText &&
    options.provenance?.origin === "real_user" &&
    options.provenance?.humanAuthored === true &&
    !isRuntimeGeneratedGoalContinuationText(operatorText)
      ? operatorText
      : "";
  // Explicit test/caller budget binds both halves; otherwise the ingress hook
  // keeps the tight 15s and the launcher gets the real engine budget.
  const ingressTimeoutMs = options.timeoutMs ?? SAIPEN_CONTINUE_TIMEOUT_MS;
  const launcherTimeoutMs =
    options.timeoutMs !== undefined
      ? options.timeoutMs
      : resolveSaipenLauncherTimeoutMs(env);
  const ingress = sealableOperatorText
    ? await attemptOperatorIngress({
        text: sealableOperatorText,
        messageId: options.messageId?.trim() || `zaicode-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        projectPath,
        saipenRoot: resolveSaipenHome(projectPath, env),
        env,
        timeoutMs: ingressTimeoutMs,
      })
    : null;
  const childEnv = await buildSaipenContinueChildEnv(
    env,
    projectPath,
    sealableOperatorText || undefined,
    sessionId,
  );
  const ask = () =>
    runLauncherProcess(launcher, ["continue", "--json"], projectPath, launcherTimeoutMs, childEnv);
  let outcome = await ask();
  try {
    const answer = parseSaipenContinueAnswer(outcome.stdout, outcome.exitCode, ingress);
    // T-826: "accepted" without a route is not a refusal, it is half an answer: the
    // boundary did its work (2026-12-12: GOAL_TASK_REPLENISHED admitted a task) and
    // the route stands now. Ask once more; a second half-answer is reported as is.
    if (!answer.contradictory && !(answer.ok && !answer.action)) return answer;
    outcome = await ask();
    return parseSaipenContinueAnswer(outcome.stdout, outcome.exitCode, ingress);
  } catch (error) {
    // A nonzero exit with no canonical receipt on stdout is a REAL launcher
    // failure (crash, missing interpreter, unparsable text): keep it
    // unavailable, preserving the exit status and its own diagnostic.
    if (error instanceof SaipenContinueUnavailableError) {
      if (outcome.exitCode !== 0) {
        const diagnostic = outcome.stderr.trim() || outcome.stdout.trim() || "no diagnostic";
        throw new SaipenContinueUnavailableError(
          `the SAIPEN launcher exited ${outcome.exitCode} without a canonical receipt: ${diagnostic}`,
          "SAIPEN_LAUNCHER_FAILED",
          {
            exitStatus: outcome.exitCode,
            stdoutExcerpt: outcome.stdout.slice(0, 500).trim(),
            stderrExcerpt: outcome.stderr.slice(0, 500).trim(),
            launcherPath: launcher,
          },
        );
      }
      throw new SaipenContinueUnavailableError(
        error.message,
        error.code,
        {
          exitStatus: outcome.exitCode,
          stdoutExcerpt: outcome.stdout.slice(0, 500).trim(),
          stderrExcerpt: outcome.stderr.slice(0, 500).trim(),
          launcherPath: launcher,
          ...error.diagnostics,
        },
      );
    }
    throw error;
  }
}
