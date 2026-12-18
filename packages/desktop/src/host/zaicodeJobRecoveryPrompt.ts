import type { ZaicodeJobRecovery } from "@zcode/shared";

function failureLines(recovery: ZaicodeJobRecovery): string {
  return recovery.failures
    .map((failure) => `- run ${failure.attempt} (${failure.kind}, ${failure.strategy}): ${failure.error}`)
    .join("\n");
}

/**
 * T52: what a recovery run of a queue job is told about the runs before it. Nothing when it only
 * continues after a single stop. With the `evidence` strategy the same session is told to stop
 * repeating what failed; a fresh worker (or any new session of a job that failed before) gets the
 * failures and is told to diagnose independently, check the real state and take another path.
 */
export function zaicodeJobRecoverySection(
  recovery: ZaicodeJobRecovery | undefined,
  newSession: boolean,
): string | null {
  if (!recovery || recovery.failures.length === 0) return null;
  if (!newSession && recovery.strategy === "resume") return null;
  const head = newSession
    ? "Earlier runs of this task stopped without verified progress; you take it over in a new session."
    : `This task stopped ${recovery.stall} time(s) in a row without verified progress.`;
  const order = newSession
    ? "Do not trust what earlier runs claimed: check the current state of the workspace yourself " +
      "(version control status and diff, the project's tests) before you act. Find the cause of " +
      "these failures independently, then take a different approach than the earlier runs. Split " +
      "the work into smaller steps you verify one by one, and hand independent parts to helpers " +
      "when delegation is offered below. Verify the result with the project's own tests."
    : "Do not repeat the approach that led to these failures. First find out why it fails (read the " +
      "error, reproduce it, check what the last runs changed), then change the approach and verify " +
      "the result with the project's own tests.";
  return [head, `Recorded failures, oldest first:\n${failureLines(recovery)}`, order].join("\n\n");
}
