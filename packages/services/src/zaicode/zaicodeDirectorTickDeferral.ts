import type { ZaicodeAuditAutopilotProject } from "@zcode/shared";

/**
 * T-671 / T-685 §5: the outcome of the tick's settlement attempt.
 *
 * A settlement that was skipped because of cooldown is NOT a successful
 * settlement: a RUNNING lane must not judge audit state that was never
 * reconciled. The variants keep that distinction out of an ambiguous `null`.
 */
export type ZaicodeSettleOutcome =
  | { kind: "answered" }
  | { kind: "pending"; reason: string }
  | { kind: "skipped"; reason: string };

export function settledOutcome(reason: string | null): ZaicodeSettleOutcome {
  if (reason === null) return { kind: "answered" };
  return { kind: "skipped", reason };
}

export function deferredOutcome(reason: string): ZaicodeSettleOutcome {
  return { kind: "pending", reason };
}

/**
 * T-671: which lanes a tick may judge when `audit.settle()` did not answer.
 *
 * The settle owns wave progression, so a RUNNING lane judged from an unsettled
 * audit would read stale state — it waits for the next tick. A
 * WAITING_EXECUTOR lane is judged from its OWN durable record (the executor
 * handback), which does not depend on the settlement at all.
 */
export function zaicodeDirectorTickDefersProject(input: {
  outcome: ZaicodeSettleOutcome;
  project: Pick<ZaicodeAuditAutopilotProject, "state">;
}): boolean {
  if (input.outcome.kind === "answered") return false;
  return input.project.state !== "WAITING_EXECUTOR";
}
