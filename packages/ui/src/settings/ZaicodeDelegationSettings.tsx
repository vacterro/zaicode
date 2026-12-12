import { useEffect, useState } from "react";
import {
  ZAICODE_AGENT_ROLES,
  ZAICODE_DELEGATION_DEFAULT_POLICY,
  ZAICODE_DELEGATION_MAX_CHILDREN_LIMIT,
  type ZaicodeAgentRole,
  type ZaicodeDelegationPolicy,
} from "@zcode/shared";
import { ZaicodePrefCheck, ZaicodePrefStepper } from "@/zaicode/ZaicodePrefControls.js";
import type { ZaicodeServices } from "@/zaicode/zaicodeServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Settings -> ZAICODE -> Delegation: how far a running coordinator may hand
 * work to helpers on its own (T-10). The limits are the operator's; the queue
 * service enforces them on every request.
 */
export function ZaicodeDelegationSettings({ services }: { services: ZaicodeServices }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const [policy, setPolicy] = useState<ZaicodeDelegationPolicy | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    void services.jobs
      .getDelegationPolicy()
      .then((value) => {
        if (!disposed) setPolicy(value);
      })
      .catch((caught: unknown) => {
        if (!disposed) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      disposed = true;
    };
  }, [services]);

  const save = (next: ZaicodeDelegationPolicy) => {
    setPolicy(next);
    void services.jobs
      .setDelegationPolicy(next)
      .then(setPolicy)
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)));
  };
  const toggleRole = (key: "parentRoles" | "childRoles", role: ZaicodeAgentRole, on: boolean) => {
    if (!policy) return;
    const current = new Set(policy[key]);
    if (on) current.add(role);
    else current.delete(role);
    save({ ...policy, [key]: ZAICODE_AGENT_ROLES.filter((item) => current.has(item)) });
  };

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4 text-ui-xs" data-zaicode-delegation-settings>
      <div>
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.delegation.title")}</h2>
        <p className="mt-1 max-w-[620px] text-ui-base text-foreground-subtle">{fmt("zaicode.settings.delegation.intro")}</p>
      </div>
      {error ? <p className="text-destructive">{error}</p> : null}
      {policy ? (
        <div className="flex max-w-[520px] flex-col gap-2">
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.delegation.helpersPerRun")}
            value={policy.maxChildrenPerParent}
            min={0}
            max={ZAICODE_DELEGATION_MAX_CHILDREN_LIMIT}
            onChange={(value) => save({ ...policy, maxChildrenPerParent: value })}
          />
          <div className="flex flex-col gap-1">
            <span className="text-foreground-subtle">{fmt("zaicode.settings.delegation.rolesMayDelegate")}</span>
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              {ZAICODE_AGENT_ROLES.filter((role) => role === "coordinator" || role === "implementer").map((role) => (
                <ZaicodePrefCheck
                  key={role}
                  checked={policy.parentRoles.includes(role)}
                  onChange={(on) => toggleRole("parentRoles", role, on)}
                  label={role}
                />
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-foreground-subtle">{fmt("zaicode.settings.delegation.helperRoles")}</span>
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              {ZAICODE_AGENT_ROLES.filter((role) => role !== "coordinator").map((role) => (
                <ZaicodePrefCheck
                  key={role}
                  checked={policy.childRoles.includes(role)}
                  onChange={(on) => toggleRole("childRoles", role, on)}
                  label={role}
                />
              ))}
            </div>
          </div>
          <button
            type="button"
            className="self-start text-foreground-subtlest underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => save(ZAICODE_DELEGATION_DEFAULT_POLICY)}
          >
            {fmt("zaicode.settings.delegation.resetDefault")}
          </button>
        </div>
      ) : null}
    </section>
  );
}
