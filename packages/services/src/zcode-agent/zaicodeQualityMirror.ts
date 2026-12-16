import type {
  ZaicodePersonaSettings,
  ZaicodeQualityPolicySnapshot,
  ZaicodeSaipenSwitchMirror,
} from "@zcode/shared";

/** What the CLI's `workspace/updateQualityPolicy` receives. */
export interface ZaicodeQualityMirrorPayload {
  policy: ZaicodeQualityPolicySnapshot | null;
  /** T-813: the workspace's REV switch; false = OFF. Absent = unknown. */
  independentReview?: boolean;
  /** T-815: the SAIPEN switch of this workspace and its sessions. Absent = all on. */
  saipen?: ZaicodeSaipenSwitchMirror;
  /** T-837: optional editable conversational personality settings. Absent = off/unchanged. */
  persona?: ZaicodePersonaSettings;
}

export interface ZaicodeQualityMirrorOptions {
  resolvePolicy?: () => Promise<ZaicodeQualityPolicySnapshot | null | undefined>;
  resolveIndependentReview?: (workspaceKey: string) => Promise<boolean | undefined>;
  resolveSaipen?: (workspaceKey: string) => ZaicodeSaipenSwitchMirror;
  resolvePersona?: () => ZaicodePersonaSettings;
  onReadError: (workspaceKey: string, error: unknown) => void;
  onPushError: (workspaceKey: string, error: unknown) => void;
}

/**
 * T-650 / T-813 / T-815: mirrors the durable quality policy and each workspace's
 * REV and SAIPEN switches into that workspace's CLI. `sync` runs before session work and again
 * before each send, so a switch reaches the next turn without a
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
      const { resolvePolicy, resolveIndependentReview, resolveSaipen, resolvePersona } = options;
      if (!resolvePolicy && !resolveIndependentReview && !resolveSaipen && !resolvePersona) return;
      let policy: ZaicodeQualityPolicySnapshot | null;
      let independentReview: boolean | undefined;
      let saipen: ZaicodeSaipenSwitchMirror | undefined;
      let persona: ZaicodePersonaSettings | undefined;
      try {
        const resolved = resolvePolicy ? await resolvePolicy() : null;
        policy = resolved && resolved.version === 1 ? resolved : null;
        independentReview = resolveIndependentReview
          ? await resolveIndependentReview(workspaceKey)
          : undefined;
        saipen = resolveSaipen?.(workspaceKey);
        persona = resolvePersona?.();
      } catch (error) {
        options.onReadError(workspaceKey, error);
        return;
      }
      // Nothing durable and no REV opinion: the CLI's built-in default stands (pre-T-813 behaviour).
      const saipenUntouched =
        !saipen || (saipen.project && Object.keys(saipen.sessions).length === 0);
      const personaUntouched =
        !persona || (!persona.enabled && Object.keys(persona.sessionOverrides).length === 0);
      if (
        !policy &&
        independentReview === undefined &&
        saipenUntouched &&
        personaUntouched &&
        !accepted.has(workspaceKey)
      ) {
        return;
      }
      const mirror = JSON.stringify({
        policy,
        independentReview: independentReview ?? null,
        saipen: saipenUntouched ? null : saipen,
        persona: personaUntouched ? null : persona,
      });
      if (accepted.get(workspaceKey) === mirror) return;
      try {
        await push({
          policy,
          ...(independentReview !== undefined ? { independentReview } : {}),
          // A CLI that was never told about the switch starts with everything on.
          ...(saipen && (!saipenUntouched || accepted.has(workspaceKey)) ? { saipen } : {}),
          ...(persona && (!personaUntouched || accepted.has(workspaceKey)) ? { persona } : {}),
        });
        accepted.set(workspaceKey, mirror);
      } catch (error) {
        options.onPushError(workspaceKey, error);
      }
    },
  };
}
