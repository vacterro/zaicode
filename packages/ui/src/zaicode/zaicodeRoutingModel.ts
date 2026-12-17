import type { ZaicodeRouteBackend } from "@zcode/shared";
import { selectableThoughtLevels } from "@zcode/shared";

/**
 * The persisted backend enum (direct|saifren|sairoute|9router) is kept only as
 * an intent label: 9router-backed providers save `sairoute`, everything else
 * saves `direct`. Execution always goes through the selected provider/model.
 */

export interface ZaicodeProviderModelProviderInput {
  providerId: string;
  providerName?: string | null;
  enabled: boolean;
  models: readonly {
    modelId: string;
    selectable: boolean;
    config?: {
      displayName?: string | null;
      optionSpecs?: { reasoningLevel?: { values?: readonly string[] | null } | null } | null;
    };
  }[];
}

export interface ZaicodeProviderModelOption {
  providerId: string;
  providerLabel: string;
  modelId: string;
  displayName?: string;
  reasoningLevels: readonly string[];
}

export interface ZaicodeProviderModelGroup {
  providerId: string;
  providerLabel: string;
  /** true when this provider fronts 9router (SAIRoute). */
  isRouter: boolean;
  options: ZaicodeProviderModelOption[];
}

const ROUTER_PROVIDER_PATTERN = /sairoute|9router|sai-route/i;

export function isRouterProvider(providerId: string, providerLabel?: string | null): boolean {
  return (
    ROUTER_PROVIDER_PATTERN.test(providerId) || ROUTER_PROVIDER_PATTERN.test(providerLabel ?? "")
  );
}

/** Router providers first (they carry the combos), then the rest in given order. */
export function buildProviderModelGroups(
  providers: readonly ZaicodeProviderModelProviderInput[],
): ZaicodeProviderModelGroup[] {
  const groups = providers
    .filter((provider) => provider.enabled)
    .map((provider) => {
      const providerLabel = provider.providerName?.trim() || provider.providerId;
      return {
        providerId: provider.providerId,
        providerLabel,
        isRouter: isRouterProvider(provider.providerId, providerLabel),
        options: provider.models
          .filter((model) => model.selectable)
          .map((model) => ({
            providerId: provider.providerId,
            providerLabel,
            modelId: model.modelId,
            ...(model.config?.displayName ? { displayName: model.config.displayName } : {}),
            reasoningLevels: selectableThoughtLevels(
              model.config?.optionSpecs?.reasoningLevel?.values ?? [],
            ),
          })),
      };
    })
    .filter((group) => group.options.length > 0);
  return [
    ...groups.filter((group) => group.isRouter),
    ...groups.filter((group) => !group.isRouter),
  ];
}

/** Backend intent label saved with the agent for a chosen provider. */
export function backendForProvider(
  providerId: string,
  providerLabel?: string | null,
): ZaicodeRouteBackend {
  return isRouterProvider(providerId, providerLabel) ? "sairoute" : "direct";
}

/**
 * Legacy agents saved `saifren` as backend with no selection. Suggest the
 * matching model so the editor can preselect it instead of showing nothing.
 */
export function legacyBackendModelId(backend: ZaicodeRouteBackend): string | null {
  return backend === "saifren" ? "SAIFREN" : null;
}

/** Find the model option matching a legacy backend inside the available groups. */
export function findLegacyModelOption(
  backend: ZaicodeRouteBackend,
  groups: readonly ZaicodeProviderModelGroup[],
): ZaicodeProviderModelOption | null {
  const modelId = legacyBackendModelId(backend);
  if (!modelId) return null;
  for (const group of groups) {
    const match = group.options.find(
      (option) => option.modelId.toLowerCase() === modelId.toLowerCase(),
    );
    if (match) return match;
  }
  return null;
}

/** "SAIRoute / SAIFREN" style label for a configured selection. */
export function formatProviderModelLabel(providerLabel: string, modelId: string): string {
  return `${providerLabel} / ${modelId}`;
}

/** The ZAICODE provider that fronts 9router: named like SAIRoute or pointing at 9router's port. */
export function findZaicodeRouterProvider<
  T extends { providerId: string; providerName?: string | null; config: unknown },
>(providers: readonly T[], routerUrl: string | null): T | null {
  const port = routerUrl
    ? (/:(\d+)/.exec(routerUrl.replace(/^[a-z]+:\/\//, ""))?.[1] ?? null)
    : null;
  return (
    providers.find((provider) => {
      const baseUrl = String(
        (provider.config as { api?: { baseUrl?: unknown } }).api?.baseUrl ?? "",
      );
      return port !== null && new RegExp(`(localhost|127\\.0\\.0\\.1):${port}(/|$)`).test(baseUrl);
    }) ??
    providers.find((provider) => isRouterProvider(provider.providerId, provider.providerName)) ??
    null
  );
}
