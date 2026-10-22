import { isRecognizedContinueCommand } from "@zcode/shared/zcode-protocol-v4";
import {
  describeZaicodeOperatorIngressState,
  zaicodeOperatorIngressStateForReasonCode,
} from "@zcode/shared/zaicode-operator-ingress";
import type { ComposerSendReadiness } from "@/shortcuts/composerShortcuts.js";
import {
  composerSubmissionBlockReadiness,
  isModelGatedSubmissionBlock,
  type ComposerSubmissionBlock,
} from "./composerSubmissionConfig.js";

/**
 * T-412: one admission truth for SAIPEN control commands.
 *
 * The host admits a recognized continuation as a COMMAND: it never becomes a
 * model prompt (bootstrap/.../continue-command.ts). The composer used to gate
 * the same text on a model-shaped gate, so an accepted `cc` was reported to the
 * operator as "The current message cannot be submitted yet." while the agent
 * was already running it. These helpers keep the composer on the host's own
 * predicate, so a command is never refused for a reason that does not apply to
 * it, and a refusal keeps the host's authoritative reason.
 */

/**
 * A draft the host will admit as a command: the exact token, no attachments.
 * Attachments turn the input back into model work (host rule, T-284).
 */
export function isMechanicalContinueDraft(text: string, hasAttachments: boolean): boolean {
  return !hasAttachments && isRecognizedContinueCommand(text);
}

/** The composer's admission verdict for one draft. */
export interface ComposerAdmission {
  /** The draft may not be submitted, and why. */
  blocked: boolean;
  /** The reason the operator reads. */
  readiness: ComposerSendReadiness;
  /** The draft is a command the host admits without a model. */
  isCommand: boolean;
}

/**
 * The composer's own admission decision, in one place.
 *
 * The pre-fix composer asked one question ("is the submission buildable?") and
 * applied the answer to every draft, so a recognized continuation was refused
 * with a model-shaped reason. The host admits that text as a COMMAND, so the
 * model-shaped blocks may not refuse it; the session and mode blocks still do.
 */
export function resolveComposerAdmission(input: {
  block: ComposerSubmissionBlock;
  draft: string;
  hasAttachments: boolean;
}): ComposerAdmission {
  const isCommand = isMechanicalContinueDraft(input.draft, input.hasAttachments);
  const blocked =
    input.block.kind !== "ready" && !(isModelGatedSubmissionBlock(input.block) && isCommand);
  return {
    blocked,
    readiness: blocked ? composerSubmissionBlockReadiness(input.block) : "ready",
    isCommand,
  };
}

/**
 * The host's refusal reason, verbatim. The host already words its refusals as
 * the operator's next step; a generic sentence here would hide that.
 *
 * T-415: a refusal that crossed the TRUST boundaries is prefixed with the
 * state it means ("Trusted operator ingress is unavailable...", "The SAIPEN
 * authority broker is unhealthy..."), so the operator can tell "you did not
 * authorize this" from "the broker is down" from "the runtime is stale". The
 * host's own sentence stays in full: the state names the boundary, the host
 * says what it said.
 */
export function describeCommandRefusal(error: unknown): string {
  const reasonCode = readReasonCode(error);
  const message = error instanceof Error && error.message.trim() ? error.message.trim() : "";
  const state = zaicodeOperatorIngressStateForReasonCode(reasonCode);
  if (state) {
    const label = describeZaicodeOperatorIngressState(state).replace(/\.$/, "");
    return message ? `${label}: ${message}` : label;
  }
  return message || reasonCode || "The command was refused by the host.";
}

/** The machine reason code of a refusal, when the error carries one. */
export function readReasonCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const candidate = (error as { reasonCode?: unknown }).reasonCode;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

/**
 * One command at a time per composer.
 *
 * A second dispatch while the first is still waiting for its ACK is a
 * duplicate, not a second turn: the host would refuse it as "session busy" and
 * the operator would read a refusal as the first command failing. The gate
 * refuses the duplicate locally and says so.
 */
export interface DirectCommandGate {
  /** Claim the gate; false when a command is already in flight. */
  begin(command: string): boolean;
  /** Release the gate. */
  end(): void;
  /** The command currently in flight, if any. */
  readonly pending: string | null;
}

export function createDirectCommandGate(): DirectCommandGate {
  let pending: string | null = null;
  return {
    begin(command: string): boolean {
      if (pending !== null) return false;
      pending = command;
      return true;
    },
    end(): void {
      pending = null;
    },
    get pending(): string | null {
      return pending;
    },
  };
}
