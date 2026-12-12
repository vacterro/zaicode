import type { ZaicodeQualityPolicySnapshot } from "@zcode/shared";

/** What the CLI's `workspace/updateQualityPolicy` receives. */
export interface ZaicodeQualityMirrorPayload {
  policy: ZaicodeQualityPolicySnapshot | null;
  /** T-813: the workspace's REV switch; false = OFF. Absent = unknown. */
  independentReview?: boolean;
}

export interface ZaicodeQualityMirrorOptions {
  resolvePolicy?: () => Promise<ZaicodeQualityPolicySnapshot | null | undefined>;
  resolveIndependentReview?: (workspaceKey: string) => Promise<boolean | undefined>;
  onReadError: (workspaceKey: string, error: unknown) => void;
  onPushError: (workspaceKey: string, error: unknown) => void;
}

/**
 * T-650 / T-813: mirrors the durable quality policy and each workspace's REV
 * switch into that workspace's CLI. `sync` runs before session work and again
 * before each send, so switching REV OFF reaches the next turn without a
 * runtime restart; it pushes only a change. Best-effort: a failed read or push
 * leaves the CLI with what it had.
 */
export function createZaicodeQualityMirror(options: ZaicodeQualityMirrorOptions) {
  /** The last mirror each workspace's CLI accepted. */
  const accepted = new Map<string, string>();
  return {
    /** A fresh CLI process starts from its defaults: forget what the previous one accepted. */
    forget(workspaceKey: string): void {
      accepted.delete(workspaceKey);
    },
    async sync(
      workspaceKey: string,
      push: (payload: ZaicodeQualityMirrorPayload) => Promise<unknown>,
    ): Promise<void> {
      const { resolvePolicy, resolveIndependentReview } = options;
      if (!resolvePolicy && !resolveIndependentReview) return;
      let policy: ZaicodeQualityPolicySnapshot | null;
      let independentReview: boolean | undefined;
      try {
        const resolved = resolvePolicy ? await resolvePolicy() : null;
        policy = resolved && resolved.version === 1 ? resolved : null;
        independentReview = resolveIndependentReview
          ? await resolveIndependentReview(workspaceKey)
          : undefined;
      } catch (error) {
        options.onReadError(workspaceKey, error);
        return;
      }
      // Nothing durable and no REV opinion: the CLI's built-in default stands (pre-T-813 behaviour).
      if (!policy && independentReview === undefined && !accepted.has(workspaceKey)) return;
      const mirror = JSON.stringify({ policy, independentReview: independentReview ?? null });
      if (accepted.get(workspaceKey) === mirror) return;
      try {
        await push({ policy, ...(independentReview !== undefined ? { independentReview } : {}) });
        accepted.set(workspaceKey, mirror);
      } catch (error) {
        options.onPushError(workspaceKey, error);
      }
    },
  };
}
