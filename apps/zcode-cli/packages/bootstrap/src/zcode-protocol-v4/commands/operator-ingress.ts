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
import type { ZaicodeOperatorIngressState } from "@zcode/shared/zaicode-operator-ingress";
import {
  resolveOperatorIngressPython,
  runOperatorIngressHookProcess as runHook,
} from "./operator-ingress-process.js";

export { resolveOperatorIngressPython };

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
  delivery_id?: string;
  /** T-752: explicit per-message revision identity so superseded revisions are distinguishable. */
  revision_id?: string;
  request_text: string;
  request_digest: string;
  session_id: string | null;
  project_lineage?: string | null;
  /**
   * T-749: the Host-written carrier holding these exact bytes. The engine
   * validates the file against `request_digest` before recording it, so a later
   * refusal can name a runnable `saipen start --file "<path>"` route instead of
   * sending the session into a digest-guessing loop.
   */
  file_path?: string;
  /** SAIHANDOFF XXIV §7: request machine-owned intake inside the registered hook worker. */
  auto_intake?: boolean;
  mid_turn?: boolean;
}

/** Build the envelope for the operator's verbatim bytes. */
export function buildOperatorIngressEnvelope(input: {
  text: string;
  messageId: string;
  sessionId: string | null;
  projectLineage?: string | null;
  carrierPath?: string | null;
  revisionId?: string | null;
  autoIntake?: boolean;
  midTurn?: boolean;
}): OperatorIngressEnvelope {
  const text = normalizeOperatorIngressText(input.text);
  return {
    message_id: input.messageId,
    delivery_id: input.messageId,
    ...(input.revisionId?.trim() ? { revision_id: input.revisionId.trim() } : {}),
    request_text: text,
    request_digest: operatorIngressDigest(text),
    session_id: input.sessionId,
    ...(input.projectLineage ? { project_lineage: input.projectLineage } : {}),
    ...(input.carrierPath?.trim() ? { file_path: input.carrierPath.trim() } : {}),
    ...(input.autoIntake ? { auto_intake: true } : {}),
    ...(input.midTurn ? { mid_turn: true } : {}),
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
  if (declared && existsSync(declared)) return declared;
  // The hook is installed into the host's real home (~/.zcode), not into
  // ZAICODE's isolated profile home: ZAICODE_HOME names the product's own
  // skills/instructions, while the running host reads its hooks from the
  // operator's home (USERPROFILE/HOME).
  // 旧环境变量或 HOME 可以指向已移走的独立 profile；依次检查真实用户目录，
  // 不让一次过期声明把已安装的 hook 误判为缺失。
  for (const home of [env.HOME?.trim(), env.USERPROFILE?.trim(), homedir()]) {
    if (!home) continue;
    const candidate = join(home, OPERATOR_INGRESS_HOOK_RELATIVE);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** SAIHANDOFF XXIV §7: machine-owned mid-turn intake outcome from the hook worker. */
export interface OperatorAutoIntakeResult {
  ok: boolean;
  code?: string | null;
  disposition?: string | null;
  receipt?: string | null;
  source?: string | null;
  ticket?: string | null;
  amended?: boolean;
  added_requirements?: string[];
  next_action?: string | null;
  detail?: string | null;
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
  /** T-442: exact broker sealing stage (e.g. issue-origin, register-worker, sealed). */
  sealStage?: string | null;
  /** T-442: exact broker sealing failure code (e.g. ORIGIN_SERVICE_UNAVAILABLE). */
  sealCode?: string | null;
  /** SAIHANDOFF XXIV §7: machine-owned intake disposition when executed by the hook. */
  autoIntake?: OperatorAutoIntakeResult | null;
}

/**
 * SAIPEN's own failure codes, read as states.
 *
 * The codes are the taxonomy's (`host_taxonomy.py`): a stale runtime is a
 * different fact from a broker that cannot be reached, and the operator
 * cannot act on both with the same sentence.
 *
 * A REFUSAL that proves something about the event -- a replayed or expired
 * capability, a session or project binding that contradicts this delivery --
 * is NOT an unhealthy broker: the broker answered, and its answer was no.
 * Telling the operator "the broker is unhealthy" would send them to restart a
 * service that is working, so those answers land on the state whose sentence
 * is true: this event carries no operator authority.
 */
/** The ingress refusals that prove something about THIS event, not the service. */
const EVENT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "HOST_PROVENANCE_UNAVAILABLE",
  "CAPABILITY_REPLAYED",
  "CAPABILITY_EXPIRED",
  "CAPABILITY_FORGED",
  "CAPABILITY_BINDING_MISMATCH",
  "BROKER_CAPABILITY_INVALID",
  "BROKER_CAPABILITY_REPLAY",
  "BROKER_CAPABILITY_EXPIRED",
  "BROKER_BINDING_MISMATCH",
  "BROKER_CLIENT_NOT_AUTHENTICATED",
  "BROKER_NOT_A_HOST_CLIENT",
  "BROKER_GENERATION_STALE",
  "HOST_UNREGISTERED",
  "HOST_UNIDENTIFIED",
  "INGRESS_TASK_MISMATCH",
  "INGRESS_TASK_CARRIER_INVALID",
]);

/**
 * T-548 / SRC-390: the identity verdicts the authority broker actually returns.
 *
 * `NOT_HOST_DESCENDANT` is not a broker fault -- it is the identity proof's own
 * answer that this caller did not descend from the registered host image
 * (`tools/saipen_engine/host_authority_identity.py`). The `HOST_*` and
 * `HOOK_NOT_FOUND` spellings are the hook-level names for the same fact, and
 * `HOST_IMAGE_UNVERIFIED` is its signer-level variant. None of them means the
 * service is sick, so none may land on `broker-unhealthy`: that sentence sends
 * the operator to restart a broker that had just answered and takes the desktop
 * down its broker-recovery route. The truthful state is the boundary one -- no
 * trusted ingress exists for this caller on this host, so the command runs
 * without operator authority instead of being reported as refused by a broken
 * service.
 */
const HOST_IDENTITY_UNPROVEN_CODES: ReadonlySet<string> = new Set([
  "NOT_HOST_DESCENDANT",
  "HOST_NOT_DESCENDANT",
  "HOOK_NOT_FOUND",
  "HOST_IMAGE_UNVERIFIED",
]);

/** Refusals that mean no trusted boundary exists for this event at all. */
const BOUNDARY_MISSING_CODES: ReadonlySet<string> = new Set([
  "PROJECT_UNBOUND",
  "HOOK_UNOBSERVABLE",
  "HOST_AUTHORITY_UNAVAILABLE",
]);

export function operatorIngressStateForCode(
  code: string | null | undefined,
): ZaicodeOperatorIngressState {
  const normalized = (code ?? "").trim().toUpperCase();
  if (normalized.includes("RUNTIME_STALE")) return "runtime-stale";
  if (normalized.includes("HOOK_STALE")) return "trusted-ingress-unavailable";
  if (HOST_IDENTITY_UNPROVEN_CODES.has(normalized)) return "trusted-ingress-unavailable";
  if (BOUNDARY_MISSING_CODES.has(normalized)) return "trusted-ingress-unavailable";
  if (EVENT_REFUSAL_CODES.has(normalized)) return "operator-authorization-required";
  return "broker-unhealthy";
}

export interface HookSealDiagnostic {
  ok: boolean;
  stage: string;
  code: string;
  category: string;
  detail: string;
}

interface HookAnswer {
  ok?: boolean;
  code?: string | null;
  detail?: string | null;
  ingress_id?: string | null;
  sealed?: boolean;
  authenticated?: boolean;
  seal?: HookSealDiagnostic | null;
  operator_origin?: unknown;
  auto_intake?: OperatorAutoIntakeResult | null;
}

async function attemptHostRecovery(input: {
  python: string;
  saipenRoot: string;
  env: NodeJS.ProcessEnv;
  hookMissing?: boolean;
  brokerUnavailable?: boolean;
  seal?: HookSealDiagnostic | null;
}): Promise<boolean> {
  const { python, saipenRoot, env, hookMissing, brokerUnavailable, seal } = input;
  // Z10: Do not silently restart or replace an untrusted broker endpoint.
  if (
    seal?.category === "untrusted" ||
    seal?.code === "ORIGIN_ENDPOINT_UNTRUSTED" ||
    seal?.code?.includes("IMPOSTOR")
  ) {
    return false;
  }

  let recovered = false;
  if (hookMissing) {
    const installScript = join(saipenRoot, "tools", "install_host_guard.py");
    if (existsSync(installScript)) {
      const outcome = await runHook(
        python,
        [installScript, OPERATOR_INGRESS_HOST_ID],
        "",
        saipenRoot,
        env,
        10_000,
      );
      if (!outcome.error && outcome.exitCode === 0) {
        recovered = true;
      }
    }
  }

  if (brokerUnavailable) {
    const serviceScript = join(saipenRoot, "tools", "authority_service.py");
    if (existsSync(serviceScript)) {
      const outcome = await runHook(
        python,
        [serviceScript, "start", "--force", "--json"],
        "",
        saipenRoot,
        env,
        10_000,
        "independent-service",
      );
      if (!outcome.error && outcome.exitCode === 0) {
        recovered = true;
      }
    }
  }

  return recovered;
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
  /** T-749: Host-written carrier path for these exact bytes. */
  carrierPath?: string | null;
  /** T-752: explicit per-message revision identity. */
  revisionId?: string | null;
  /** SAIHANDOFF XXIV §7: request machine-owned intake inside the hook worker. */
  autoIntake?: boolean;
  midTurn?: boolean;
}): Promise<OperatorIngressAttempt> {
  const env = input.env ?? process.env;
  const python = input.python ?? (env.SAIPEN_PYTHON?.trim() || resolveOperatorIngressPython(env));
  let hook = resolveOperatorIngressHook(env);
  const saipenRoot = input.saipenRoot ?? input.projectPath;

  let recoveryAttempted = false;
  if (!hook && saipenRoot) {
    const recovered = await attemptHostRecovery({
      python,
      saipenRoot,
      env,
      hookMissing: true,
    });
    recoveryAttempted = true;
    if (recovered) {
      hook = resolveOperatorIngressHook(env);
    }
  }

  if (!hook) {
    return {
      delivered: false,
      state: "trusted-ingress-unavailable",
      detail:
        "the SAIPEN ingress hook is not installed for this host, so the request travels without operator authority",
      ingressId: null,
      sealed: false,
      sealStage: "hook-resolution",
      sealCode: "HOOK_NOT_INSTALLED",
    };
  }

  const envelope = buildOperatorIngressEnvelope({
    text: input.text,
    messageId: input.messageId,
    sessionId: input.sessionId,
    carrierPath: input.carrierPath ?? null,
    revisionId: input.revisionId ?? null,
    autoIntake: input.autoIntake === true,
    midTurn: input.midTurn === true,
  });
  const event = buildOperatorIngressEvent(envelope, {
    cwd: input.projectPath,
    actor: input.actor ?? null,
    sessionId: input.sessionId,
  });
  const args = [
    hook,
    "--host",
    OPERATOR_INGRESS_HOST_ID,
    "--saipen-root",
    saipenRoot,
  ];
  const timeoutMs = input.timeoutMs ?? 15_000;
  let outcome = await runHook(python, args, JSON.stringify(event), input.projectPath, env, timeoutMs);
  if (outcome.error) {
    return {
      delivered: false,
      state: "broker-unhealthy",
      detail: outcome.error,
      ingressId: null,
      sealed: false,
      sealStage: "hook-spawn",
      sealCode: "HOOK_SPAWN_ERROR",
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
      sealStage: "hook-answer",
      sealCode: "HOOK_UNREADABLE_ANSWER",
    };
  }

  if (answer.ok !== true) {
    return {
      delivered: false,
      state: operatorIngressStateForCode(answer.code),
      detail: answer.detail ?? answer.code ?? "the ingress hook refused the operator event",
      ingressId: answer.ingress_id ?? null,
      sealed: false,
      sealStage: answer.seal?.stage ?? "hook-refusal",
      sealCode: answer.code ?? answer.seal?.code ?? "HOOK_REFUSED",
    };
  }

  let sealed = answer.sealed === true || (answer.authenticated === true && answer.operator_origin !== undefined);
  let seal = answer.seal;

  // Bounded recovery when broker is unavailable
  if (!sealed && !recoveryAttempted && saipenRoot) {
    const isBrokerUnavailable =
      seal?.category === "unavailable" ||
      seal?.code === "ORIGIN_SERVICE_UNAVAILABLE" ||
      Boolean(seal?.code && seal.code.endsWith("_UNREACHABLE"));

    if (isBrokerUnavailable) {
      const recovered = await attemptHostRecovery({
        python,
        saipenRoot,
        env,
        brokerUnavailable: true,
        seal,
      });
      recoveryAttempted = true;
      if (recovered) {
        outcome = await runHook(python, args, JSON.stringify(event), input.projectPath, env, timeoutMs);
        if (!outcome.error) {
          try {
            const retryAnswer = JSON.parse(outcome.stdout.trim()) as HookAnswer;
            if (retryAnswer.ok === true) {
              answer = retryAnswer;
              sealed = retryAnswer.sealed === true || (retryAnswer.authenticated === true && retryAnswer.operator_origin !== undefined);
              seal = retryAnswer.seal;
            }
          } catch {
            // fallback to initial answer
          }
        }
      }
    }
  }

  if (!sealed) {
    const sealStage = seal?.stage ?? null;
    const sealCode = seal?.code ?? null;
    const sealDetail = seal?.detail ?? answer.detail ?? "no seal detail";

    let state: ZaicodeOperatorIngressState;
    if (seal) {
      if (
        seal.category === "unavailable" ||
        seal.code === "ORIGIN_SERVICE_UNAVAILABLE" ||
        seal.code.endsWith("_UNREACHABLE")
      ) {
        state = "broker-unhealthy";
      } else if (seal.category === "untrusted" || EVENT_REFUSAL_CODES.has(seal.code)) {
        state = "operator-authorization-required";
      } else {
        state = operatorIngressStateForCode(seal.code);
      }
    } else {
      state = "operator-authorization-required";
    }

    const stageSuffix = seal ? ` [stage: ${sealStage}, code: ${sealCode}]: ${sealDetail}` : "";
    const detail =
      answer.detail ??
      `the SAIPEN ingress hook wrote the envelope but the authority broker did not seal an operator origin for this event${stageSuffix}`;

    return {
      delivered: true,
      state,
      detail,
      ingressId: answer.ingress_id ?? null,
      sealed: false,
      sealStage,
      sealCode,
    };
  }

  return {
    delivered: true,
    state: "command-admitted",
    detail: answer.detail ?? null,
    ingressId: answer.ingress_id ?? null,
    sealed: true,
    sealStage: "sealed",
    sealCode: "OPERATOR_ORIGIN_SEALED",
    autoIntake: answer.auto_intake ?? null,
  };
}
