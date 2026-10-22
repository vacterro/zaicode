// T-415: the native operator ingress of the ZAICODE host.
//
// A `cc` typed by the operator and a `cc` produced by the model are the same
// bytes. SAIPEN does not take the word of whoever forwards them: the engine
// digests the operator's own text (`ingress_digest`) and looks for a host
// ingress envelope that carries the SAME digest AND a broker-sealed
// `operator_origin`. A model can write a file, a transcript or an envelope --
// it can produce a matching digest -- but it cannot produce a sealed origin,
// because the broker mints one only for an event it proved came from the
// registered host application.
//
// The ZAICODE side of that contract is three small things:
//
// 1. the CLASSIFICATION: only the CLI ingress may say `real_user`, so this
//    module reads the already-classified provenance and never the raw wire;
// 2. the ENVELOPE: the operator's verbatim bytes, digested exactly as SAIPEN
//    digests them, bound to the delivering session;
// 3. the DELIVERY: the installed SAIPEN ingress hook for this host, which
//    asks the broker to seal the origin and writes the envelope.
//
// The delivery is optional by design: with no hook installed the command
// still runs (the launch carrier still travels), it simply carries no
// operator authority, and the operator is told so. A host that invents
// authority when the broker is missing is the failure this module exists to
// prevent.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { ZaicodeOperatorIngressState } from "@zcode/shared/zaicode-operator-ingress";

/** The host id SAIPEN's adapter registry knows this product as. */
export const OPERATOR_INGRESS_HOST_ID = "zaicode";

/** The action the operator's own event carries: continue the active work. */
export const OPERATOR_INGRESS_ACTION = "continue";

/** Where the installed ingress hook lives, relative to the host's own home. */
export const OPERATOR_INGRESS_HOOK_RELATIVE = join(".zcode", "hooks", "saipen-guard.py");

/** The env var that overrides the hook path (the SAIPEN installer sets it). */
export const OPERATOR_INGRESS_HOOK_ENV = "SAIPEN_INGRESS_HOOK";

/** The env var that names the session the ingress belongs to. */
export const OPERATOR_INGRESS_SESSION_ENV = "SAIPEN_HOST_SESSION";

/**
 * The operator's bytes, normalized exactly as SAIPEN normalizes them.
 *
 * SAIPEN: `text.replace("\r\n","\n").replace("\r","\n").strip()` then
 * `sha256(utf8)`. A digest computed any other way is a digest SAIPEN cannot
 * match, and a mismatching envelope is refused as a replay.
 */
export function normalizeOperatorIngressText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

/** The digest SAIPEN computes for the same bytes. */
export function operatorIngressDigest(text: string): string {
  return createHash("sha256").update(normalizeOperatorIngressText(text), "utf8").digest("hex");
}

/**
 * Is this submission the operator's own?
 *
 * The CLI ingress (`input-intent.ts`) is the only place that may classify a
 * submission as `real_user`, and it demotes a wire-declared `real_user` to
 * `unknown`. So a provenance that says `real_user` here was granted by the
 * ingress, not claimed by a producer. Everything else -- an automatic
 * continuation, an import, a system notice, an unknown origin -- is NOT the
 * operator and may never mint an ingress envelope.
 */
export function isOperatorIngressSubmission(provenance: {
  origin?: string | null;
  humanAuthored?: boolean | null;
} | null | undefined): boolean {
  return provenance?.origin === "real_user" && provenance?.humanAuthored === true;
}

/** The ingress envelope SAIPEN's engine reads back from the ingress cache. */
export interface OperatorIngressEnvelope {
  message_id: string;
  request_text: string;
  request_digest: string;
  session_id: string | null;
  project_lineage?: string | null;
}

/** Build the envelope for the operator's verbatim bytes. */
export function buildOperatorIngressEnvelope(input: {
  text: string;
  messageId: string;
  sessionId: string | null;
  projectLineage?: string | null;
}): OperatorIngressEnvelope {
  const text = normalizeOperatorIngressText(input.text);
  return {
    message_id: input.messageId,
    request_text: text,
    request_digest: operatorIngressDigest(text),
    session_id: input.sessionId,
    ...(input.projectLineage ? { project_lineage: input.projectLineage } : {}),
  };
}

/**
 * The guard/hook event that carries the envelope.
 *
 * `tool_name` is `read`: the operator's prompt has no file effect at all, and
 * the guard classifies an unclassified tool as a consequential effect. The
 * ingress write is the point of the event, not a tool call.
 */
export function buildOperatorIngressEvent(
  envelope: OperatorIngressEnvelope,
  context: { cwd: string; actor?: string | null; sessionId?: string | null },
): Record<string, unknown> {
  return {
    event: "before_tool",
    host: OPERATOR_INGRESS_HOST_ID,
    cwd: context.cwd,
    tool_name: "read",
    tool_input: {},
    ...(context.actor ? { actor: context.actor } : {}),
    ...(context.sessionId ? { session_id: context.sessionId } : {}),
    host_ingress: envelope,
  };
}

/** Where the installed ingress hook is, or null when it is not installed. */
export function resolveOperatorIngressHook(env: NodeJS.ProcessEnv = process.env): string | null {
  const declared = env[OPERATOR_INGRESS_HOOK_ENV]?.trim();
  if (declared) return existsSync(declared) ? declared : null;
  const home = env.ZAICODE_HOME?.trim() || homedir();
  const candidate = join(home, OPERATOR_INGRESS_HOOK_RELATIVE);
  return existsSync(candidate) ? candidate : null;
}

/** The outcome of one ingress attempt. */
export interface OperatorIngressAttempt {
  /** The envelope was delivered and the engine can read it. */
  delivered: boolean;
  /** Which state the operator is shown. */
  state: ZaicodeOperatorIngressState;
  /** SAIPEN's own words, when it refused. */
  detail: string | null;
  /** The ingress id the engine recorded, when it answered. */
  ingressId: string | null;
  /** The broker sealed an operator origin for this event. */
  sealed: boolean;
}

/**
 * SAIPEN's own failure codes, read as states.
 *
 * The codes are the taxonomy's (`host_taxonomy.py`): a stale runtime is a
 * different fact from a broker that cannot be reached, and the operator
 * cannot act on both with the same sentence.
 */
export function operatorIngressStateForCode(
  code: string | null | undefined,
): ZaicodeOperatorIngressState {
  const normalized = (code ?? "").trim().toUpperCase();
  if (normalized.includes("RUNTIME_STALE")) return "runtime-stale";
  if (normalized.includes("HOOK_STALE")) return "trusted-ingress-unavailable";
  return "broker-unhealthy";
}

interface HookAnswer {
  ok?: boolean;
  code?: string | null;
  detail?: string | null;
  ingress_id?: string | null;
  sealed?: boolean;
  operator_origin?: unknown;
}

/**
 * Deliver the operator's ingress envelope to the installed hook.
 *
 * The hook is SAIPEN's own artifact: it asks the broker to seal an operator
 * origin and writes the envelope into the engine's ingress cache. The product
 * never mints authority itself -- it only carries the operator's bytes to the
 * boundary that can.
 */
export async function attemptOperatorIngress(input: {
  text: string;
  messageId: string;
  sessionId: string | null;
  projectPath: string;
  saipenRoot?: string | null;
  actor?: string | null;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  python?: string;
}): Promise<OperatorIngressAttempt> {
  const env = input.env ?? process.env;
  const hook = resolveOperatorIngressHook(env);
  if (!hook) {
    return {
      delivered: false,
      state: "trusted-ingress-unavailable",
      detail:
        "the SAIPEN ingress hook is not installed for this host, so the request travels without operator authority",
      ingressId: null,
      sealed: false,
    };
  }
  const envelope = buildOperatorIngressEnvelope({
    text: input.text,
    messageId: input.messageId,
    sessionId: input.sessionId,
  });
  const event = buildOperatorIngressEvent(envelope, {
    cwd: input.projectPath,
    actor: input.actor ?? null,
    sessionId: input.sessionId,
  });
  const python = input.python ?? (env.SAIPEN_PYTHON?.trim() || "python");
  const args = [
    hook,
    "--host",
    OPERATOR_INGRESS_HOST_ID,
    "--saipen-root",
    input.saipenRoot ?? input.projectPath,
  ];
  const outcome = await runHook(python, args, JSON.stringify(event), input.projectPath, env, input.timeoutMs ?? 15_000);
  if (outcome.error) {
    return {
      delivered: false,
      state: "broker-unhealthy",
      detail: outcome.error,
      ingressId: null,
      sealed: false,
    };
  }
  let answer: HookAnswer;
  try {
    answer = JSON.parse(outcome.stdout.trim()) as HookAnswer;
  } catch {
    return {
      delivered: false,
      state: "broker-unhealthy",
      detail:
        outcome.exitCode === 0
          ? "the SAIPEN ingress hook did not answer with JSON"
          : `the SAIPEN ingress hook exited ${outcome.exitCode} without an answer`,
      ingressId: null,
      sealed: false,
    };
  }
  if (answer.ok !== true) {
    return {
      delivered: false,
      state: operatorIngressStateForCode(answer.code),
      detail: answer.detail ?? answer.code ?? "the ingress hook refused the operator event",
      ingressId: answer.ingress_id ?? null,
      sealed: false,
    };
  }
  return {
    delivered: true,
    state: "command-admitted",
    detail: answer.detail ?? null,
    ingressId: answer.ingress_id ?? null,
    sealed: answer.sealed === true || answer.operator_origin !== undefined,
  };
}

interface HookOutcome {
  stdout: string;
  exitCode: number | null;
  error: string | null;
}

function runHook(
  python: string,
  args: string[],
  payload: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<HookOutcome> {
  return new Promise<HookOutcome>((resolve) => {
    let stdout = "";
    let settled = false;
    const child = spawn(python, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (outcome: HookOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ stdout, exitCode: null, error: "the SAIPEN ingress hook did not answer in time" });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", (error) =>
      finish({ stdout, exitCode: null, error: `the SAIPEN ingress hook could not be started: ${error.message}` }),
    );
    child.on("close", (code) => finish({ stdout, exitCode: code, error: null }));
    child.stdin.on("error", () => {
      /* the hook may exit before reading stdin; the exit code is the verdict */
    });
    child.stdin.end(payload, "utf8");
  });
}
