import { useEffect, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import {
  ZAICODE_FREE_POOL,
  ZAICODE_FREE_PROVIDERS,
  ZAICODE_OWN_POOL,
  formatZaicodeDuration,
} from "@zcode/shared";
import { getZaicodeRouterBridge, useZaicodeRouter } from "@/zaicode/zaicodeRouter.js";
import {
  addZaicodeFreeKeyFromUi,
  describeZaicodeFreeModelsAdded,
  refreshZaicodeRouterHost,
  scanZaicodeFreeModelsFromUi,
  checkZaicodeRouterModelsFromUi,
  setZaicodeRouterModeFromUi,
  useZaicodeRouterSetup,
  type ZaicodeRouterMode,
  type ZaicodeRouterSetupStep,
} from "@/zaicode/zaicodeRouterSetup.js";
import { runZaicodeRouterSetup } from "@/zaicode/useZaicodeRouterAutoSetup.js";
import { ZaicodeRouterStatus } from "@/zaicode/ZaicodeRouterStatus.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Router -> Overview, top: SAIFREN without setup (SRC-035, T-46). What runs,
 * whether the first token came, one Autotroubleshoot button that repairs the
 * chain, the free-model scan, free keys in one paste, and where SAIOPP (your
 * own best: subscriptions, paid keys) is filled.
 */

const MODES: readonly { value: ZaicodeRouterMode; labelId: string; hintId: string }[] = [
  { value: "auto", labelId: "zaicode.settings.quickstart.modeAuto", hintId: "zaicode.settings.quickstart.modeAutoHint" },
  { value: "shared", labelId: "zaicode.settings.quickstart.modeShared", hintId: "zaicode.settings.quickstart.modeSharedHint" },
  { value: "isolated", labelId: "zaicode.settings.quickstart.modeIsolated", hintId: "zaicode.settings.quickstart.modeIsolatedHint" },
];

const STEP_MARK: Record<ZaicodeRouterSetupStep["status"], { mark: string; className: string }> = {
  ok: { mark: "✓", className: "text-[var(--color-success)]" },
  fixed: { mark: "✚", className: "text-[var(--zaicode-highlight,var(--color-warning))]" },
  failed: { mark: "✗", className: "text-destructive" },
  skipped: { mark: "·", className: "text-foreground-subtlest" },
};

function StepList({ steps }: { steps: readonly ZaicodeRouterSetupStep[] }) {
  return (
    <ul className="flex flex-col gap-px" data-zaicode-router-steps>
      {steps.map((step) => (
        <li key={step.id} className="grid grid-cols-[14px_150px_1fr] items-baseline gap-1">
          <span className={STEP_MARK[step.status].className}>{STEP_MARK[step.status].mark}</span>
          <span className="truncate text-foreground">{step.label}</span>
          <span className="min-w-0 break-words text-foreground-subtle">{step.detail}</span>
        </li>
      ))}
    </ul>
  );
}

function FreeKeyRow({ providerId }: { providerId: string }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const provider = ZAICODE_FREE_PROVIDERS.find((entry) => entry.id === providerId)!;
  const platform = usePlatform();
  const busy = useZaicodeRouterSetup((state) => state.busy);
  const refreshRouter = useZaicodeRouter((state) => state.refresh);
  const [key, setKey] = useState("");
  const add = async () => {
    const result = await addZaicodeFreeKeyFromUi(provider.id, key);
    toast(result.message);
    if (result.ok) {
      setKey("");
      void refreshRouter();
    }
  };
  return (
    <div className="grid grid-cols-[170px_1fr] items-center gap-2 border-b border-border/40 py-0.5 last:border-b-0">
      <span className="truncate text-foreground" title={provider.blurb}>
        {provider.name}
      </span>
      <span className="flex min-w-0 items-center gap-1">
        <span className="min-w-0 flex-1 truncate text-foreground-subtlest" title={provider.blurb}>
          {provider.blurb}
        </span>
        {provider.keyUrl ? (
          <button
            type="button"
            className="shrink-0 underline text-foreground-subtle"
            onClick={() => platform.openExternal(provider.keyUrl!)}
          >
            {fmt("zaicode.settings.quickstart.getFreeKey")}
          </button>
        ) : null}
        <input
          type="password"
          className="w-40 border border-border bg-background px-1 text-foreground"
          placeholder={fmt("zaicode.settings.quickstart.pasteKey")}
          value={key}
          onChange={(event) => setKey(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && key.trim()) void add();
          }}
        />
        <Button
          size="sm"
          variant="ghost"
          className="h-5 px-1"
          disabled={!key.trim() || busy === "key"}
          onClick={() => void add()}
        >
          {fmt("zaicode.settings.quickstart.add")}
        </Button>
      </span>
    </div>
  );
}

export function ZaicodeRouterQuickStart() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const { providerSettingsService } = useServices();
  const state = useZaicodeRouterSetup();
  const refreshRouter = useZaicodeRouter((store) => store.refresh);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    void refreshZaicodeRouterHost();
    const timer = window.setInterval(() => {
      setNow(Date.now());
      void refreshZaicodeRouterHost();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const host = state.host;
  const last = state.last;
  const steps = [...(last?.steps ?? []), ...(state.appStep ? [state.appStep] : [])];
  const troubleshoot = async () => {
    const result = await runZaicodeRouterSetup(providerSettingsService, "troubleshoot");
    void refreshRouter();
    toast(
      result?.ok
        ? fmt("zaicode.settings.quickstart.worksToast", { pool: ZAICODE_FREE_POOL, detail: result.firstToken?.detail ?? fmt("zaicode.settings.quickstart.okWord") })
        : fmt("zaicode.settings.quickstart.someStepsNeedYou"),
    );
  };
  const scan = async () => {
    const result = await scanZaicodeFreeModelsFromUi();
    const card = result ? describeZaicodeFreeModelsAdded(result.added) : null;
    toast(
      result
        ? [
            card?.title ?? fmt("zaicode.settings.quickstart.modelScanComplete"),
            fmt("zaicode.settings.quickstart.providersChecked", { checked: result.checked }),
            result.removed.length ? fmt("zaicode.settings.quickstart.removedUnsupported", { count: result.removed.length }) : "",
            result.errors.length ? fmt("zaicode.settings.quickstart.providerErrors", { count: result.errors.length }) : "",
          ]
            .filter(Boolean)
            .join(" · ")
        : fmt("zaicode.settings.quickstart.scanUnavailable"),
    );
    void refreshRouter();
  };
  const check = async () => {
    const result = await checkZaicodeRouterModelsFromUi().catch((error) => {
      toast(String(error));
      return null;
    });
    if (result)
      toast(fmt("zaicode.settings.quickstart.checkToast", { checked: result.checked }));
  };
  const providerChecks =
    state.check && state.check.checkedAt >= (state.scan?.lastScanAt ?? 0)
      ? state.check.providers
      : (state.scan?.providers ?? []);
  return (
    <section
      className="flex flex-col gap-2 border border-[var(--zaicode-highlight,var(--color-border))] bg-card p-3 text-ui-xs"
      data-zaicode-router-quickstart
    >
      <ZaicodeRouterStatus />
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.quickstart.title", { pool: ZAICODE_FREE_POOL })}</h2>
          <p className="max-w-[680px] text-foreground-subtle">{fmt("zaicode.settings.quickstart.intro", { free: ZAICODE_FREE_POOL, own: ZAICODE_OWN_POOL })}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <Button
            size="sm"
            variant="secondary"
            disabled={state.busy !== null}
            onClick={() => void troubleshoot()}
            data-zaicode-autotroubleshoot
          >
            {state.busy === "troubleshoot" || state.busy === "setup"
              ? fmt("zaicode.settings.quickstart.checking")
              : fmt("zaicode.settings.quickstart.autotroubleshoot")}
          </Button>
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.quickstart.checksRepairsNote")}</span>
        </div>
      </div>

      <div className="grid grid-cols-[90px_1fr] items-center gap-x-2 gap-y-1">
        <span className="text-foreground-subtle">{fmt("zaicode.settings.quickstart.routerWord")}</span>
        <span className="flex flex-wrap items-center gap-1">
          {MODES.map((mode) => (
            <button
              key={mode.value}
              type="button"
              title={fmt(mode.hintId)}
              disabled={state.busy !== null}
              className={cn(
                "border px-1.5 leading-4",
                host?.requestedMode === mode.value
                  ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                  : "border-border text-foreground-subtle hover:bg-hover",
              )}
              onClick={() =>
                void setZaicodeRouterModeFromUi(mode.value)
                  .then(() => runZaicodeRouterSetup(providerSettingsService, "setup"))
                  .then(() => refreshRouter())
              }
            >
              {fmt(mode.labelId)}
            </button>
          ))}
          <span className="text-foreground-subtlest">
            {host
              ? `${host.mode === "isolated" ? fmt("zaicode.settings.quickstart.ownWord") : fmt("zaicode.settings.quickstart.yoursWord")} · ${host.url}${host.managed ? (host.running ? fmt("zaicode.settings.quickstart.runningSuffix") : fmt("zaicode.settings.quickstart.stoppedSuffix")) : ""}${host.restarts > 0 ? fmt("zaicode.settings.quickstart.restartedSuffix", { count: host.restarts }) : ""}`
              : "…"}
          </span>
        </span>
        <span className="text-foreground-subtle">{fmt("zaicode.settings.quickstart.firstToken")}</span>
        <span
          className={cn(
            last?.firstToken
              ? last.firstToken.ok
                ? "text-[var(--color-success)]"
                : "text-destructive"
              : "text-foreground-subtlest",
          )}
        >
          {last?.firstToken
            ? last.firstToken.ok
              ? fmt("zaicode.settings.quickstart.answeredLine", { pool: ZAICODE_FREE_POOL, detail: `${last.firstToken.detail.replace(new RegExp(`^${fmt("zaicode.settings.quickstart.answeredPrefix")}`), "")}${last.firstToken.servedBy ? ` (${last.firstToken.servedBy})` : ""}` })
              : last.firstToken.detail
            : fmt("zaicode.settings.quickstart.notCheckedRun")}
        </span>
        <span className="text-foreground-subtle">{fmt("zaicode.settings.quickstart.freeScanWord")}</span>
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-foreground-subtlest">
            {state.lastScanAt
              ? fmt("zaicode.settings.quickstart.lastScanAgo", { duration: formatZaicodeDuration(now - state.lastScanAt) })
              : fmt("zaicode.settings.quickstart.notYetHourly")}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="h-5 px-1"
            disabled={state.busy !== null}
            onClick={() => void scan()}
          >
            {state.busy === "scan" ? fmt("zaicode.settings.quickstart.scanning") : fmt("zaicode.settings.quickstart.addModels")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="h-5 px-1"
            disabled={state.busy !== null}
            onClick={() => void check()}
            data-zaicode-router-model-check
          >
            {state.busy === "check" ? fmt("zaicode.settings.quickstart.checking") : fmt("zaicode.settings.quickstart.checkWord")}
          </Button>
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.quickstart.metadataNote")}</span>
          {state.scan && state.scan.added.length > 0 ? (
            <span className="text-foreground">{fmt("zaicode.settings.quickstart.addedPrefix", { list: state.scan.added.map((entry) => entry.id).join(", ") })}</span>
          ) : null}
          {state.scan && state.scan.removed.length > 0 ? (
            <span className="text-destructive">{fmt("zaicode.settings.quickstart.removedPrefix", { list: state.scan.removed.join(", ") })}</span>
          ) : null}
          {state.scan && state.scan.errors.length > 0 ? (
            <span className="text-destructive" title={state.scan.errors.join("\n")}>
              {fmt("zaicode.settings.quickstart.scanErrors", { count: state.scan.errors.length })}
            </span>
          ) : null}
        </span>
      </div>

      {providerChecks.length > 0 ? (
        <details className="border-t border-border/60 pt-1" data-zaicode-router-model-checks>
          <summary className="cursor-pointer text-foreground">
            {fmt("zaicode.settings.quickstart.providerListings", { live: providerChecks.filter((provider) => provider.status === "reachable").length, total: providerChecks.length })}
          </summary>
          <p className="py-1 text-foreground-subtle">{fmt("zaicode.settings.quickstart.providerListingsHint")}</p>
          <ul className="max-h-60 overflow-auto">
            {providerChecks.map((provider) => (
              <li
                key={provider.provider}
                className="flex flex-wrap gap-x-2 border-b border-border/40 py-1"
                title={provider.detail}
              >
                <span className="text-foreground">
                  {provider.name} ({provider.prefix})
                </span>
                <span
                  className={
                    provider.status === "unavailable"
                      ? "text-destructive"
                      : "text-foreground-subtle"
                  }
                >
                  {provider.status}
                </span>
                <span className="text-foreground-subtlest">
                  {fmt("zaicode.settings.quickstart.modelsFreeLine", { models: provider.models, free: provider.free })}
                  {provider.ms !== null ? fmt("zaicode.settings.quickstart.msSuffix", { ms: provider.ms }) : ""}
                </span>
                <span className="min-w-0 break-words text-foreground-subtle">
                  {provider.detail}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {steps.length > 0 ? (
        <div className="border-t border-border/60 pt-1">
          <span className="text-foreground-subtle">
            {state.lastKind === "troubleshoot" ? fmt("zaicode.settings.quickstart.autotroubleshoot") : fmt("zaicode.settings.quickstart.startupCheck")}
          </span>
          <StepList steps={steps} />
        </div>
      ) : null}

      <div className="border-t border-border/60 pt-1">
        <span className="text-foreground-subtle">{fmt("zaicode.settings.quickstart.moreFree")}</span>
        {ZAICODE_FREE_PROVIDERS.filter((provider) => !provider.keyless).map((provider) => (
          <FreeKeyRow key={provider.id} providerId={provider.id} />
        ))}
      </div>

      <div className="border-t border-border/60 pt-1 text-foreground-subtle">
        {fmt("zaicode.settings.quickstart.ownPoolNote", { own: ZAICODE_OWN_POOL, link: fmt("zaicode.settings.quickstart.providersPageLink") })}
      </div>
    </section>
  );
}
