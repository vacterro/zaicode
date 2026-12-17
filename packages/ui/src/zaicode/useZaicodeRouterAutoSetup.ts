import { useEffect } from "react";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { projectProviderSettingsViewToFormProviders } from "@/lib/providerSettingsFormProjection.js";
import { useZaicodeRouter } from "./zaicodeRouter.js";
import { findZaicodeRouterProvider } from "./zaicodeRoutingModel.js";
import {
  getZaicodeRouterSetupBridge,
  refreshZaicodeRouterHost,
  scanZaicodeFreeModelsFromUi,
  useZaicodeRouterSetup,
  type ZaicodeRouterBootstrapResult,
  type ZaicodeRouterSetupStep,
} from "./zaicodeRouterSetup.js";
import {
  refreshZaicodeSubscriptionReadiness,
  setZaicodeSubscriptionService,
  syncZaicodeSubscriptionModels,
} from "./zaicodeSubscriptionSync.js";
import { zaicodeActiveText } from "../i18n/activeText.js";
import { playZaicodeSound } from "./zaicodeSoundBus.js";

type ProviderSettingsService = ReturnType<typeof useServices>["providerSettingsService"];

const ROUTER_PROVIDER_NAME = "SAIRoute";
const SCAN_EVERY_MS = 60 * 60 * 1000;
const SCAN_CHECK_MS = 10 * 60 * 1000;

let started = false;

function portOf(url: string | null | undefined): string | null {
  return url ? (/:(\d+)(?:\/|$)/.exec(url.replace(/^[a-z]+:\/\//, ""))?.[1] ?? null) : null;
}

function baseUrlOf(provider: { config: unknown }): string {
  return String((provider.config as { api?: { baseUrl?: unknown } }).api?.baseUrl ?? "");
}

async function ensureRouterProvider(service: ProviderSettingsService, result: ZaicodeRouterBootstrapResult): Promise<ZaicodeRouterSetupStep> {
  const url = result.host.url;
  const proxy = await getZaicodeRouterSetupBridge()?.getZaicodeSubscriptionProxy?.();
  if (!proxy) return { id: "app", label: zaicodeActiveText("zaicode.routerAutoSetup.modelList"), status: "failed", detail: zaicodeActiveText("zaicode.routerAutoSetup.continuityInferenceProxyUnavailable") };
  const inferenceUrl = `${proxy.url}/router`;
  const accessKey = proxy.token;
  const providers = projectProviderSettingsViewToFormProviders(await service.getView());
  let provider = findZaicodeRouterProvider(providers, url);
  const apiConfig = { type: "openai-chat-completions", baseUrl: `${inferenceUrl}/v1` } as const;
  let created = false;
  if (!provider) {
    const made = await service.createPersonalProvider({
      providerName: ROUTER_PROVIDER_NAME,
      initialConfig: { access: { type: "api-key", apiKey: accessKey }, api: { ...apiConfig } },
    });
    provider = projectProviderSettingsViewToFormProviders(await service.getView()).find((entry) => entry.providerId === made.providerId) ?? null;
    created = true;
  } else if (baseUrlOf(provider).replace(/\/+$/, "") !== apiConfig.baseUrl) {
    // The router moved (shared <-> isolated): same provider, new address and key.
    const { builtinModelIds: _builtin, personalModelIds: _models, ...fields } = provider.personalConfig as Record<string, unknown>;
    await service.savePersonalProviderOverlay(provider.providerId, {
      ...structuredClone(fields),
      access: { type: "api-key", apiKey: accessKey },
      api: { ...(fields.api as object | undefined), ...apiConfig },
    } as never);
  }
  if (!provider) return { id: "app", label: zaicodeActiveText("zaicode.routerAutoSetup.modelList"), status: "failed", detail: zaicodeActiveText("zaicode.routerAutoSetup.sairouteCouldNotBeCreated") };
  // T51：保留用户的模型、额度和默认选择。只移除旧版初始化标记。
  try {
    localStorage.removeItem("zaicode-pool-limits-rev");
  } catch {
    // Storage can be disabled.
  }
  // 首次接入 SAIRoute 时路由的免费模型即可使用；不再创建池，也不改默认模型。
  if (created) playZaicodeSound("free.ready");
  return {
    id: "app",
    label: zaicodeActiveText("zaicode.routerAutoSetup.modelList"),
    status: created ? "fixed" : "ok",
    detail: zaicodeActiveText("zaicode.routerAutoSetup.pointsAt", { provider: provider.providerName || ROUTER_PROVIDER_NAME, url }),
  };
}

/** Bootstrap (start) or Autotroubleshoot (button): main process chain, then the app-side link. */
export async function runZaicodeRouterSetup(service: ProviderSettingsService, kind: "setup" | "troubleshoot"): Promise<ZaicodeRouterBootstrapResult | null> {
  const bridge = getZaicodeRouterSetupBridge();
  if (!bridge) return null;
  useZaicodeRouterSetup.setState({ busy: kind });
  try {
    const host = await refreshZaicodeRouterHost();
    const providers = projectProviderSettingsViewToFormProviders(await service.getView());
    const existing = findZaicodeRouterProvider(providers, host?.url ?? null);
    const throughProxy = existing && /\/router\/v1\/?$/.test(baseUrlOf(existing));
    const needKey = kind === "troubleshoot" || !existing || (!throughProxy && portOf(baseUrlOf(existing)) !== portOf(host?.url));
    const result =
      kind === "troubleshoot" ? await bridge.troubleshootZaicodeRouter!() : await bridge.bootstrapZaicodeRouter!({ needKey });
    let appStep: ZaicodeRouterSetupStep;
    try {
      appStep = result.host && (result.ok || result.apiKey || existing) ? await ensureRouterProvider(service, result) : { id: "app", label: zaicodeActiveText("zaicode.routerAutoSetup.modelList"), status: "skipped", detail: zaicodeActiveText("zaicode.routerAutoSetup.routerNotReady") };
    } catch (error) {
      appStep = { id: "app", label: zaicodeActiveText("zaicode.routerAutoSetup.modelList"), status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    useZaicodeRouterSetup.setState({ last: result, lastKind: kind, appStep, host: result.host });
    // T-134: SAIHOME's routing card read the router before SAIFREN existed and kept "no SAIFREN pool" (a red
    // HEALTH on a first start) until its next refresh: read it again now that the pools are in place.
    void useZaicodeRouter.getState().refresh().catch(() => undefined);
    return result;
  } catch (error) {
    logger.warn("[zaicode-router] setup failed", { error: error instanceof Error ? error.message : String(error) });
    return null;
  } finally {
    useZaicodeRouterSetup.setState({ busy: null });
  }
}

async function scanIfDue(): Promise<void> {
  const last = useZaicodeRouterSetup.getState().lastScanAt;
  if (last !== null && Date.now() - last < SCAN_EVERY_MS) return;
  // T-51: what the scan adds is not news for the operator. Settings > Router says it when asked to scan.
  await scanZaicodeFreeModelsFromUi().catch(() => null);
}

/** Mount once (ZAICODE runtime): setup at start, then the hourly health scan. */
export function useZaicodeRouterAutoSetup(): void {
  const { providerSettingsService } = useServices();
  useEffect(() => {
    if (started || !getZaicodeRouterSetupBridge()) return;
    started = true;
    let timer: number | null = null;
    let disposed = false;
    // 状态只投影主进程的 supervisor；不能只在 Settings 打开时才知道路由已回退。
    void refreshZaicodeRouterHost().catch(() => null);
    const statusTimer = window.setInterval(() => void refreshZaicodeRouterHost().catch(() => null), 15_000);
    setZaicodeSubscriptionService(providerSettingsService);
    // Subscription accounts as models (SRC-061): after the router is up, then with every health check.
    const syncAccounts = (force: boolean) =>
      void syncZaicodeSubscriptionModels({ force }).then(() => refreshZaicodeSubscriptionReadiness({ force }));
    void runZaicodeRouterSetup(providerSettingsService, "setup").then(() => {
      if (disposed) return;
      syncAccounts(true);
      void scanIfDue();
      timer = window.setInterval(() => {
        void scanIfDue();
        syncAccounts(false);
      }, SCAN_CHECK_MS);
    });
    return () => {
      disposed = true;
      window.clearInterval(statusTimer);
      if (timer !== null) window.clearInterval(timer);
      setZaicodeSubscriptionService(null);
      started = false;
    };
  }, [providerSettingsService]);
}
