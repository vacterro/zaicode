import { useEffect, useState, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { getZaicodeRouterBridge, useZaicodeRouter, type ZaicodeRouterStatus } from "@/zaicode/zaicodeRouter.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { ZaicodeRouterPools } from "./ZaicodeRouterPools.js";
import { ZaicodeRouterQuickStart } from "./ZaicodeRouterQuickStart.js";
import { ZaicodeRouterProviders } from "./ZaicodeRouterProviders.js";
import { ZaicodeRouterSubscriptions } from "./ZaicodeRouterSubscriptions.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Settings -> ZAICODE -> Router: the local 9router (SAIRoute) from inside
 * ZAICODE. Providers and their keys, the pools ZAICODE runs on (SAIFREN,
 * SAIOPP, yours), today's traffic, and the router itself (start, dashboard,
 * the 9router_extra update). Every change is made in 9router and read back.
 */

type Tab = "overview" | "subscriptions" | "providers" | "pools";

const STATUS_TEXT_ID: Record<ZaicodeRouterStatus, string> = {
  idle: "zaicode.settings.routerSettings.statusIdle",
  loading: "zaicode.settings.routerSettings.statusLoading",
  up: "zaicode.settings.routerSettings.statusUp",
  down: "zaicode.settings.routerSettings.statusDown",
  unavailable: "zaicode.settings.routerSettings.statusUnavailable",
};

function fmtNum(value: number | null): string {
  return value === null ? "—" : value.toLocaleString("en-US");
}

function Block({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-3 text-ui-xs">
      <div>
        <h2 className="text-ui-lg text-foreground">{title}</h2>
        {hint ? <p className="mt-0.5 max-w-[640px] text-foreground-subtle">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Overview() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const router = useZaicodeRouter();
  const bridge = getZaicodeRouterBridge();
  const [confirmUpdate, setConfirmUpdate] = useState(false);
  const report = (result: { ok: boolean; message: string } | undefined) => {
    if (result) toast(result.message);
  };
  const platform = usePlatform();
  return (
    <Block
      title="9router"
      hint={fmt("zaicode.settings.routerSettings.intro")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            "border px-1.5",
            router.status === "up" ? "border-[#4f9a2f] text-[#7cc45a]" : router.status === "down" ? "border-destructive text-destructive" : "border-border text-foreground-subtle",
          )}
          data-zaicode-router-status={router.status}
        >
          ● {fmt(STATUS_TEXT_ID[router.status])}
        </span>
        {router.version ? <span className="text-foreground">v{router.version}</span> : null}
        {router.version && !router.version.includes("extra") ? (
          <span className="text-[#e0a040]" title={fmt("zaicode.settings.routerSettings.noExtraPatchesTitle")}>{fmt("zaicode.settings.routerSettings.noExtraPatches")}</span>
        ) : null}
        {router.info ? <span className="text-foreground-subtlest">{router.info.url}</span> : null}
      </div>
      {router.message ? <p className="text-destructive">{router.message}</p> : null}
      {router.info && !router.info.credential ? (
        <p className="text-[#e0a040]">{fmt("zaicode.settings.routerSettings.noCredential")}</p>
      ) : null}
      <div className="flex flex-wrap gap-1">
        <Button size="sm" variant="secondary" onClick={() => void router.refresh()} disabled={router.status === "loading"}>
          {fmt("zaicode.settings.routerSettings.refresh")}
        </Button>
        {router.status === "down" ? (
          <Button size="sm" variant="secondary" onClick={() => void bridge?.startZaicodeRouter?.().then(report).then(() => window.setTimeout(() => void router.refresh(), 6000))}>
            {fmt("zaicode.settings.routerSettings.start9router")}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => void bridge?.openZaicodeRouterDashboard?.("").then(report)}>
          {fmt("zaicode.settings.routerSettings.openDashboard")}
        </Button>
        {router.info?.extraUpdateScript ? (
          confirmUpdate ? (
            <span className="flex items-center gap-1 border border-[#e0a040] px-1">
              <span className="text-foreground">{fmt("zaicode.settings.routerSettings.extraUpdateConfirm")}</span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setConfirmUpdate(false);
                  void bridge?.runZaicodeRouterExtraUpdate?.().then(report);
                }}
              >
                {fmt("zaicode.settings.routerSettings.runIt")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmUpdate(false)}>
                {fmt("zaicode.settings.routerSettings.cancel")}
              </Button>
            </span>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setConfirmUpdate(true)} title={router.info.extraUpdateScript}>
              {fmt("zaicode.settings.routerSettings.extraUpdateButton")}
            </Button>
          )
        ) : router.info && bridge?.setZaicodeRouterExtraUpdate ? (
          <Button
            size="sm"
            variant="ghost"
            title={fmt("zaicode.settings.routerSettings.extraScriptTitle")}
            disabled={!platform.selectFile}
            onClick={() => {
              void (async () => {
                const selected = await platform.selectFile?.();
                if (!selected) return;
                const result = await bridge?.setZaicodeRouterExtraUpdate?.(selected);
                if (result) toast(result.message);
                if (result?.ok) await router.refresh();
              })();
            }}
          >
            {fmt("zaicode.settings.routerSettings.chooseExtraScript")}
          </Button>
        ) : null}
      </div>
      {router.status === "up" ? (
        <div className="grid grid-cols-2 gap-1 sm:grid-cols-5">
          {(
            [
              [fmt("zaicode.settings.routerSettings.providersStat"), String(router.connections.length)],
              [fmt("zaicode.settings.routerSettings.poolsStat"), String(router.combos.length)],
              [fmt("zaicode.settings.routerSettings.requestsToday"), fmtNum(router.usage?.requests ?? null)],
              [fmt("zaicode.settings.routerSettings.inputTokensToday"), fmtNum(router.usage?.inputTokens ?? null)],
              [fmt("zaicode.settings.routerSettings.outputTokensToday"), fmtNum(router.usage?.outputTokens ?? null)],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="border border-border px-2 py-1">
              <div className="text-foreground-subtlest">{label}</div>
              <div className="tabular-nums text-foreground">{value}</div>
            </div>
          ))}
        </div>
      ) : null}
      {router.status === "up" ? (
        <p className="text-foreground-subtle">{fmt("zaicode.settings.routerSettings.endpointNote", { url: `${router.info?.url ?? ""}/v1` })}</p>
      ) : null}
    </Block>
  );
}

export function ZaicodeRouterSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const refresh = useZaicodeRouter((state) => state.refresh);
  const status = useZaicodeRouter((state) => state.status);
  const [tab, setTab] = useState<Tab>(() => {
    const requested = useZaicodeRouter.getState().requestedTab;
    return requested === "subscriptions" || requested === "providers" || requested === "pools" ? requested : "overview";
  });
  useEffect(() => {
    useZaicodeRouter.getState().requestTab(null);
    let reading = false;
    const update = () => {
      if (reading || document.visibilityState === "hidden") return;
      reading = true;
      void refresh().finally(() => { reading = false; });
    };
    update();
    const timer = window.setInterval(update, 3000);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [refresh]);
  const tabs: { id: Tab; label: string }[] = [
    { id: "overview", label: fmt("zaicode.settings.routerSettings.tabOverview") },
    { id: "subscriptions", label: fmt("zaicode.settings.routerSettings.tabSubscriptions") },
    { id: "providers", label: fmt("zaicode.settings.routerSettings.tabProviders") },
    { id: "pools", label: fmt("zaicode.settings.routerSettings.tabPools") },
  ];
  return (
    <div className="flex flex-col gap-3" data-zaicode-router-settings>
      <div className="flex gap-px" role="tablist">
        {tabs.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            className={cn(
              "border px-2 py-0.5 text-ui-xs",
              tab === entry.id
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
            )}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {tab === "overview" || status !== "up" ? <ZaicodeRouterQuickStart /> : null}
      {tab === "overview" || status !== "up" ? <Overview /> : null}
      {tab === "subscriptions" && status === "up" ? <ZaicodeRouterSubscriptions /> : null}
      {tab === "providers" && status === "up" ? <ZaicodeRouterProviders /> : null}
      {tab === "pools" && status === "up" ? <ZaicodeRouterPools /> : null}
    </div>
  );
}
