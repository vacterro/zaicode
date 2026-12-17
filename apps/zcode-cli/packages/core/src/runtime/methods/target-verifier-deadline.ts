/**
 * A verifier that has not answered in this long is treated as a failed check, never an endless hang.
 *
 * T-41: 120 s cut off real answers. Live on 2026-12-17 a slow reasoning model answered in 28 to 116 s when it
 * answered in time, and 6 of 14 checks were ended at exactly 120 s. A goal that is done then never hears so.
 */
export const TARGET_VERIFIER_TIMEOUT_MS = 10 * 60_000;

export interface TargetVerifierDeadline {
  signal: AbortSignal;
  /** Names the deadline when it ended the request: the provider only says "cancelled". */
  explain(error: unknown): unknown;
}

export function targetVerifierDeadline(
  abortSignal: AbortSignal | undefined,
  timeoutMs = TARGET_VERIFIER_TIMEOUT_MS,
): TargetVerifierDeadline {
  const expired = AbortSignal.timeout(timeoutMs);
  return {
    signal: abortSignal ? AbortSignal.any([abortSignal, expired]) : expired,
    explain: (error) =>
      expired.aborted && !abortSignal?.aborted
        ? new Error(`the model did not answer within ${Math.round(timeoutMs / 1000)} s`, {
            cause: error,
          })
        : error,
  };
}
