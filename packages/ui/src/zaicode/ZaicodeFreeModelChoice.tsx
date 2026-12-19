import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { projectProviderSettingsViewToFormProviders } from "@/lib/providerSettingsFormProjection.js";
import { getZaicodeRouterSetupBridge, scanZaicodeFreeModelsFromUi, useZaicodeRouterSetup } from "./zaicodeRouterSetup.js";

export interface ZaicodeFreeModelChoiceViewProps {
  choices: { id: string; provider: string }[];
  pending: boolean;
  saving: boolean;
  failed: boolean;
  text: (id: string) => string;
  onChoose: (id: string) => void;
  onRetry: () => void;
}

export function ZaicodeFreeModelChoiceView({
  choices,
  pending,
  saving,
  failed,
  text,
  onChoose,
  onRetry,
}: ZaicodeFreeModelChoiceViewProps) {
  const loading = saving || (!choices.length && !failed && pending);
  return (
    <div className="order-last flex w-full flex-wrap items-center gap-2 text-ui-base">
      {choices.length ? (
        <label className="flex min-w-0 flex-wrap items-center gap-2">
          {text("zaicode.firstModel.label")}
          <select
            data-testid="zaicode-free-model-choice"
            className="min-w-0 max-w-full border border-border bg-surface px-2 py-1 text-foreground"
            value=""
            disabled={saving}
            onChange={(event) => onChoose(event.target.value)}
          >
            <option disabled value="">{text("zaicode.firstModel.choose")}</option>
            {choices.map(({ id, provider }) => <option key={id} value={id}>{provider} · {id}</option>)}
          </select>
        </label>
      ) : null}
      <span role="status" className="text-foreground-subtle">
        {text(loading ? "common.loading" : failed ? "zaicode.firstModel.failed"
          : choices.length ? "zaicode.firstModel.notice" : "zaicode.firstModel.empty")}
      </span>
      {!loading && (!choices.length || failed) ? (
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>{text("common.retry")}</Button>
      ) : null}
    </div>
  );
}

export function ZaicodeFreeModelChoice() {
  const { intl } = useZCodeIntl();
  const { providerSettingsService } = useServices();
  const { scan, busy } = useZaicodeRouterSetup();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const choices = scan?.choices ?? [];
  const text = (id: string) => intl.formatMessage({ id });

  useEffect(() => {
    if (!scan && !busy && !failed) {
      void scanZaicodeFreeModelsFromUi().catch(() => setFailed(true));
    }
  }, [scan, busy, failed]);

  async function choose(id: string) {
    if (saving || !choices.some((choice) => choice.id === id)) return;
    setSaving(true);
    setFailed(false);
    try {
      const proxy = await getZaicodeRouterSetupBridge()?.getZaicodeSubscriptionProxy?.();
      const providers = projectProviderSettingsViewToFormProviders(await providerSettingsService.getView());
      const provider = providers.find((item) => item.enabled && proxy &&
        item.config.api?.baseUrl === proxy.url + "/router/v1");
      if (provider?.models.some((model) => model.modelId === id)) return;
      if (!provider) {
        setFailed(true);
        return;
      }
      await providerSettingsService.addPersonalModel(provider.providerId, id, { enabled: true }, true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  if (!getZaicodeRouterSetupBridge()?.scanZaicodeFreeModels) return null;
  return (
    <ZaicodeFreeModelChoiceView
      choices={choices}
      pending={Boolean(busy) || !scan}
      saving={saving}
      failed={failed}
      text={text}
      onChoose={(id) => void choose(id)}
      onRetry={() => {
        setFailed(false);
        void scanZaicodeFreeModelsFromUi().catch(() => setFailed(true));
      }}
    />
  );
}
