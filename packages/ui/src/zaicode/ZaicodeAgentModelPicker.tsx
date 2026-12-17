import { useMemo } from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useServices } from "@/hooks/useServices.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { resolveProviderSettingsFormProviders } from "@/lib/providerSettingsFormProjection.js";
import { getProviderFormLabel } from "@/lib/providerSettingsFormTypes.js";
import {
  buildProviderModelGroups,
  type ZaicodeProviderModelGroup,
  type ZaicodeProviderModelOption,
} from "./zaicodeRoutingModel.js";
import type { ProviderSettingsView } from "@zcode/services";

export interface ZaicodeProviderModelSelection {
  providerId: string;
  providerLabel: string;
  modelId: string;
  reasoningLevels: readonly string[];
}

/** Reads the configured providers and projects them into pool groups. */
export function projectZaicodeProviderModelGroups(view: ProviderSettingsView | null): ZaicodeProviderModelGroup[] {
  return buildProviderModelGroups(resolveProviderSettingsFormProviders({ view }).map((provider) => ({
    providerId: provider.providerId, providerName: getProviderFormLabel(provider),
    enabled: provider.enabled, models: provider.models,
  })));
}

export function useZaicodeProviderModelGroups(): { groups: ZaicodeProviderModelGroup[]; loading: boolean } {
  const { providerSettingsService } = useServices();
  const read = useProviderSettingsServiceView(providerSettingsService);
  const view = read.state.status === "ready" ? read.state.view : null;
  const groups = useMemo(() => projectZaicodeProviderModelGroups(view), [view]);
  return { groups, loading: read.state.status === "loading" };
}

function ModelButton({
  option,
  selected,
  onSelect,
}: {
  option: ZaicodeProviderModelOption;
  selected: boolean;
  onSelect: (option: ZaicodeProviderModelOption) => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={selected ? "secondary" : "ghost"}
      aria-pressed={selected}
      className={cn(
        "h-auto min-w-0 w-full justify-start py-1 text-left",
        selected && "bg-selected text-foreground",
      )}
      onClick={() => onSelect(option)}
    >
      <span className="flex min-w-0 flex-col">
        <span className="break-all whitespace-normal leading-tight">{option.modelId}</span>
      </span>
    </Button>
  );
}

export function ZaicodeAgentModelPicker({
  groups,
  loading,
  providerId,
  modelId,
  onChange,
}: {
  groups: readonly ZaicodeProviderModelGroup[];
  loading: boolean;
  providerId: string;
  modelId: string;
  onChange: (selection: ZaicodeProviderModelSelection) => void;
}) {
  const { intl } = useZCodeIntl();
  const isSelected = (option: ZaicodeProviderModelOption) =>
    option.providerId === providerId && option.modelId === modelId;
  const select = (option: ZaicodeProviderModelOption) =>
    onChange({
      providerId: option.providerId,
      providerLabel: option.providerLabel,
      modelId: option.modelId,
      reasoningLevels: option.reasoningLevels,
    });
  if (loading) {
    return (
      <p className="text-ui-xs text-foreground-subtlest">
        {intl.formatMessage({ id: "common.loading" })}
      </p>
    );
  }

  if (groups.length === 0) {
    return (
      <p className="text-ui-xs text-foreground-subtlest">
        {intl.formatMessage({ id: "settings.modelProvider.modelsEmpty" })}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {groups.map((group) => (
        <div key={group.providerId} className="flex flex-col gap-1">
          <span className="flex items-center gap-1 text-ui-xs text-foreground-subtle">
            {group.providerLabel}
          </span>
          <div className="grid grid-cols-1 gap-1 min-[28rem]:grid-cols-2">
            {group.options.map((option) => (
              <ModelButton
                key={`${option.providerId}/${option.modelId}`}
                option={option}
                selected={isSelected(option)}
                onSelect={select}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
