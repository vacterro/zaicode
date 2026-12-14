/**
 * `taskkill /F` returns before Windows has reaped the process, so a single reading right after it
 * can still list the pid, most often on a loaded machine (T-845: the T818-W6 live test failed that
 * way in a full run). The exit is re-read for a bounded window; still listed after it stays
 * unconfirmed, never assumed gone. Bounded by readings, so an injected sleep cannot spin forever.
 */
export type ZaicodeExitSettle = { timeoutMs: number; intervalMs: number; sleep?: (ms: number) => Promise<void> };

const DEFAULT_EXIT_SETTLE: ZaicodeExitSettle = { timeoutMs: 3_000, intervalMs: 150 };

export async function settleZaicodeExit(exited: () => Promise<boolean>, settle: ZaicodeExitSettle = DEFAULT_EXIT_SETTLE): Promise<boolean> {
  const pause = settle.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const readings = Math.max(1, Math.ceil(settle.timeoutMs / Math.max(1, settle.intervalMs)) + 1);
  for (let reading = 1; !(await exited()); reading += 1) {
    if (reading >= readings) return false;
    await pause(settle.intervalMs);
  }
  return true;
}
