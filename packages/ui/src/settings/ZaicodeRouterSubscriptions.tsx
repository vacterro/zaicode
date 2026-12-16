import { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useModelProviders } from "@/hooks/useModelProviders.js";
import { setZaicodeDefaultModel, useZaicodeDefaultModel } from "@/zaicode/zaicodeDefaultModel.js";
import { readZaicodeCurrentWorkspace } from "@/zaicode/zaicodeEngines.js";
import { getZaicodeRouterBridge, useZaicodeRouter } from "@/zaicode/zaicodeRouter.js";
import { ZaicodeReadinessBar, type ZaicodeReadinessView } from "@/zaicode/ZaicodeReadinessBar.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeEngineBarPrefs } from "@/zaicode/zaicodeEngineBarPrefs.js";
import { ZaicodePrefCheck } from "@/zaicode/ZaicodePrefControls.js";
import {
  decorateZaicodeAccountGroups,
  refreshZaicodeSubscriptionReadiness,
  syncZaicodeSubscriptionModels,
  useZaicodeSubscriptions,
} from "@/zaicode/zaicodeSubscriptionSync.js";

/**
 * Router -> Subscriptions as models (SRC-061). Every subscription account
 * connected in 9router is a provider of its own in the model menu: "Codex 1",
 * "Claude 2", ... with the vendor's models and their real efforts. ZAICODE
 * keeps that list in step with 9router by itself; this page shows what it
 * did, how much each account has left, and says how the account is chosen.
 */

export function ZaicodeRouterSubscriptions() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const router = useZaicodeRouter();
  const subscriptions = useZaicodeSubscriptions();
  const barPrefs = useZaicodeEngineBarPrefs();
  const workspacePath = readZaicodeCurrentWorkspace()?.path ?? "";
  const { modelProviders } = useModelProviders({ workspacePath });
  const [open, setOpen] = useState<string | null>(null);
  // REQ-009: the visible default selection, live from the established
  // default-model state (same key the composer and new sessions read).
  const currentDefault = useZaicodeDefaultModel();
  const makeDefault = (providerId: string, modelId: string, accountLabel: string) => {
    setZaicodeDefaultModel({ providerId, modelId });
    toast(fmt("zaicode.settings.routerSubscriptions.defaultToast", { account: accountLabel, model: modelId }));
  };

  useEffect(() => {
    void refreshZaicodeSubscriptionReadiness();
  }, []);

  const providerOf = useMemo(
    () => Object.fromEntries(Object.entries(subscriptions.providerAccount).map(([providerId, connectionId]) => [connectionId, providerId])),
    [subscriptions.providerAccount],
  );
  const bars = useMemo(
    () =>
      decorateZaicodeAccountGroups(
        subscriptions.accounts.map(
          (account): { key: string; readiness?: ZaicodeReadinessView } => ({
            key: `registry-provider:${providerOf[account.connectionId] ?? ""}`,
          }),
        ),
        subscriptions,
      ),
    [providerOf, subscriptions],
  );
  const fillFirst = !router.settings || !("fallbackStrategy" in router.settings) || router.settings.fallbackStrategy !== "round-robin";

  const syncNow = async () => {
    const result = await syncZaicodeSubscriptionModels({ force: true });
    await refreshZaicodeSubscriptionReadiness({ force: true });
    toast(result.detail || fmt("zaicode.settings.routerSubscriptions.upToDate"));
  };

  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-3 text-ui-xs" data-zaicode-router-subscriptions data-zaicode-help="accounts">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.routerSubscriptions.title")}</h2>
          <p className="mt-0.5 max-w-[720px] text-foreground-subtle">{fmt("zaicode.settings.routerSubscriptions.intro")}</p>
          <p className="mt-1 max-w-[720px] text-foreground-subtlest">{fmt("zaicode.settings.routerSubscriptions.choiceNote")}</p>
          <div className="mt-2" data-zaicode-subscription-tiles-toggle>
            <ZaicodePrefCheck
              checked={barPrefs.showSubs}
              onChange={(showSubs) => barPrefs.update({ showSubs })}
              label={fmt("zaicode.engineModelRow.subscriptionTilesLabel")}
            />
          </div>
        </div>
        <Button size="sm" variant="outline" className="h-6 shrink-0 gap-1 px-2" disabled={subscriptions.busy} onClick={() => void syncNow()}>
          <RefreshCw className="size-3" />
          {fmt("zaicode.settings.routerSubscriptions.syncNow")}
        </Button>
      </div>
      {!fillFirst ? (
        <p className="text-[#e0a040]">{fmt("zaicode.settings.routerSubscriptions.fillFirstNote")}</p>
      ) : null}
      {subscriptions.last ? (
        <p className="text-foreground-subtlest">
          {fmt("zaicode.settings.routerSubscriptions.lastSync", { detail: `${subscriptions.last.status === "failed" ? fmt("zaicode.settings.routerSubscriptions.failedPrefix") : ""}${subscriptions.last.detail}` })}
        </p>
      ) : null}
      {subscriptions.accounts.length === 0 ? (
        <p className="text-foreground-subtle">
          {fmt("zaicode.settings.routerSubscriptions.noneConnected", { link: fmt("zaicode.settings.routerSubscriptions.connectOne") })}
        </p>
      ) : null}
      {subscriptions.accounts.map((account, index) => {
        const providerId = providerOf[account.connectionId];
        const provider = modelProviders.find((entry) => entry.providerId === providerId);
        const readiness = bars[index]?.readiness;
        const models = provider?.models ?? [];
        return (
          <div key={account.connectionId} className="flex flex-col gap-0.5 border border-border p-2" data-zaicode-account={account.label}>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="font-normal text-foreground hover:underline"
                onClick={() => setOpen(open === account.connectionId ? null : account.connectionId)}
              >
                {account.label}
              </button>
              <span className="min-w-0 truncate text-foreground-subtlest">{account.identity}</span>
              {!account.active ? <span className="text-[#e0a040]">{fmt("zaicode.settings.routerSubscriptions.offIn9router")}</span> : null}
              <span className="ml-auto flex items-center gap-2">
                {readiness ? (
                  <ZaicodeReadinessBar view={readiness} width={48} />
                ) : null}
                <span className="text-foreground-subtlest">{providerId ? fmt("zaicode.settings.routerSubscriptions.modelsInMenu", { count: models.length }) : fmt("zaicode.settings.routerSubscriptions.notInMenu")}</span>
              </span>
            </div>
            {open === account.connectionId && provider ? (
              <div className="flex max-h-[220px] flex-col overflow-y-auto">
                {models.map((model) => {
                  const isDefault =
                    currentDefault?.providerId === provider.providerId &&
                    currentDefault?.modelId === model.modelId;
                  return (
                    <div
                      key={model.modelId}
                      className="flex items-center gap-2 border-b border-border/40 px-1 last:border-b-0"
                      title={isDefault ? fmt("zaicode.settings.routerSubscriptions.defaultTitle", { account: account.label }) : fmt("zaicode.settings.routerSubscriptions.defaultRightClickTitle", { account: account.label })}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        makeDefault(provider.providerId, model.modelId, account.label);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-foreground">{model.modelId}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-5 px-1"
                        aria-pressed={isDefault}
                        data-default-model={isDefault ? "true" : undefined}
                        title={isDefault ? fmt("zaicode.settings.routerSubscriptions.defaultTitle", { account: account.label }) : fmt("zaicode.settings.routerSubscriptions.makeDefaultTitle")}
                        onClick={() => makeDefault(provider.providerId, model.modelId, account.label)}
                      >
                        {isDefault ? fmt("zaicode.settings.routerSubscriptions.defaultCheck") : fmt("zaicode.settings.routerSubscriptions.defaultButton")}
                      </Button>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
