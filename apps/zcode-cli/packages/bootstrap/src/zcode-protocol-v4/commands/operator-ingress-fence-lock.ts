// T-756 / MODE2-42 §4: atomic replacement protects one write, not the order of
// competing revisions. One exclusive create per message is the serialization
// primitive; an unsequenced writer must not touch the fence at all.
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { OperatorIngressRevocationDeps } from "./operator-ingress-revocation.js";

const FENCE_LOCK_STALE_MS = 10_000;
const FENCE_LOCK_DEADLINE_MS = 4_000;
const FENCE_LOCK_POLL_MS = 20;

export interface FenceLock {
  release: () => Promise<void>;
}

/** `msg:r3:<digest>` -> 3; absent/unparseable -> 0. */
export function revisionOrdinal(revisionId: string | null | undefined): number {
  if (!revisionId) return 0;
  const match = /:r(\d+)(?::|$)/u.exec(revisionId);
  if (!match) return 0;
  const parsed = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Take the message's exclusive slot. `null` means this writer could not prove
 * ordering (held by another writer past the deadline, or uncreatable), so the
 * caller must treat the revocation as not authoritative.
 */
export async function acquireFenceLock(
  lockPath: string,
  deps: OperatorIngressRevocationDeps,
): Promise<FenceLock | null> {
  const deadline = Date.now() + FENCE_LOCK_DEADLINE_MS;
  const statFn = deps.stat ?? stat;
  for (;;) {
    try {
      await deps.mkdir(dirname(lockPath), { recursive: true });
      const handle = await deps.open(lockPath, "wx");
      try {
        await handle.writeFile(
          `${JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() })}\n`,
          { encoding: "utf8" },
        );
      } finally {
        await handle.close();
      }
      return {
        release: async () => {
          await deps.rm(lockPath, { force: true }).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return null;
      try {
        const info = await statFn(lockPath);
        if (Date.now() - info.mtimeMs > FENCE_LOCK_STALE_MS) {
          await deps.rm(lockPath, { force: true }).catch(() => undefined);
          continue;
        }
      } catch {
        // The holder released between our open and stat; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) return null;
      await deps.sleep(FENCE_LOCK_POLL_MS);
    }
  }
}
