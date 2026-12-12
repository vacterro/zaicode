import { useMemo, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import {
  isZaicodeComboNameValid,
  moveZaicodeComboModel,
  withZaicodeComboStrategy,
  type ZaicodeComboStrategy,
  type ZaicodeRouterCombo,
} from "@zcode/shared";
import { useZaicodeRouter, zaicodeRouterChange } from "@/zaicode/zaicodeRouter.js";
import { SortableProviderModelList } from "./model-provider-section/SortableProviderModelList.js";
import { ZaicodeRouterRecovery } from "./ZaicodeRouterRecovery.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Router -> Pools: 9router combos, the pools ZAICODE runs on. Order is the
 * fallback order; the strategy says how 9router walks the list. Each change
 * is saved to 9router at once and read back.
 */

const inputClass = "min-w-0 border border-border bg-background px-1 py-0.5 text-foreground";

const STRATEGIES: readonly { value: ZaicodeComboStrategy; labelId: string; hintId: string }[] = [
  { value: "fallback", labelId: "zaicode.settings.router.strategy.fallback.label", hintId: "zaicode.settings.routerPools.strategyFallbackHint" },
  { value: "round-robin", labelId: "zaicode.settings.router.strategy.roundRobin.label", hintId: "zaicode.settings.routerPools.strategyRoundRobinHint" },
  { value: "fusion", labelId: "zaicode.settings.router.strategy.fusion.label", hintId: "zaicode.settings.routerPools.strategyCouncilHint" },
];

let poolFmt: ((id: string, values?: Record<string, string | number>) => string) | null = null;
function saveModels(combo: ZaicodeRouterCombo, models: string[]) {
  const label = poolFmt ? poolFmt("zaicode.settings.router.savingPool") : "Saving pool";
  return zaicodeRouterChange(label, { method: "PUT", path: `/api/combos/${combo.id}`, body: { models } }).then((result) => {
    if (!result.ok) toast(`${combo.name}: ${result.message}`);
  });
}

function PoolCard({ combo, modelIds }: { combo: ZaicodeRouterCombo; modelIds: readonly string[] }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  poolFmt = fmt;
  const settings = useZaicodeRouter((state) => state.settings);
  const busy = useZaicodeRouter((state) => state.busy);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const setStrategy = (strategy: ZaicodeComboStrategy) => {
    const current = (settings?.comboStrategies ?? {}) as Record<string, unknown>;
    void zaicodeRouterChange(fmt("zaicode.settings.router.savingStrategy"), {
      method: "PATCH",
      path: "/api/settings",
      body: { comboStrategies: withZaicodeComboStrategy(current, combo.name, strategy) },
    }).then((result) => {
      if (!result.ok) toast(`${combo.name}: ${result.message}`);
    });
  };
  const add = () => {
    const model = adding.trim();
    if (!model) return;
    if (combo.models.includes(model)) {
      toast(fmt("zaicode.settings.router.alreadyInPool", { model, pool: combo.name }));
      return;
    }
    setAdding("");
    void saveModels(combo, [...combo.models, model]);
  };
  const listId = `zaicode-router-models-${combo.id}`;
  return (
    <div className="flex flex-col gap-1 border border-border p-2" data-zaicode-router-pool={combo.name}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="font-semibold text-foreground hover:underline" onClick={() => setOpen(!open)}>
          {open ? "▾" : "▸"} {combo.name}
        </button>
        <span className="text-foreground-subtlest">{fmt("zaicode.settings.router.pool.modelsCount", { count: combo.models.length })}</span>
        <span className="flex gap-px" role="radiogroup" aria-label={fmt("zaicode.settings.router.pool.strategyAria", { name: combo.name })}>
          {STRATEGIES.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={combo.strategy === option.value}
              title={fmt(option.hintId)}
              className={cn(
                "border px-1",
                combo.strategy === option.value
                  ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                  : "border-border text-foreground-subtle hover:text-foreground",
              )}
              onClick={() => setStrategy(option.value)}
            >
              {fmt(option.labelId)}
            </button>
          ))}
        </span>
        <span className="ml-auto">
          {confirmDelete ? (
            <span className="flex items-center gap-1">
              <span className="text-destructive">{fmt("zaicode.settings.router.pool.deleteConfirm", { name: combo.name })}</span>
              <Button
                size="sm"
                variant="secondary"
                className="h-5 px-1"
                onClick={() => {
                  setConfirmDelete(false);
                  void zaicodeRouterChange(fmt("zaicode.settings.router.deletingPool"), { method: "DELETE", path: `/api/combos/${combo.id}` }).then((result) =>
                    toast(result.ok ? fmt("zaicode.settings.router.pool.deletedToast", { name: combo.name }) : result.message),
                  );
                }}
              >
                {fmt("zaicode.settings.router.pool.delete")}
              </Button>
              <Button size="sm" variant="ghost" className="h-5 px-1" onClick={() => setConfirmDelete(false)}>
                {fmt("zaicode.settings.router.pool.keep")}
              </Button>
            </span>
          ) : (
            <Button size="sm" variant="ghost" className="h-5 px-1" onClick={() => setConfirmDelete(true)}>
              {fmt("zaicode.settings.router.pool.deleteEllipsis")}
            </Button>
          )}
        </span>
      </div>
      {!open ? (
        <div className="truncate text-foreground-subtle" title={combo.models.join("\n")}>
          {combo.models.slice(0, 4).join(" · ")}
          {combo.models.length > 4 ? fmt("zaicode.settings.router.pool.moreSuffix", { count: combo.models.length - 4 }) : ""}
        </div>
      ) : (
        <>
          <div className="flex max-h-[320px] flex-col overflow-y-auto border border-border" aria-label={fmt("zaicode.settings.router.pool.modelsAria", { name: combo.name })}>
            <SortableProviderModelList modelIds={combo.models} onReorder={busy ? undefined : (models) => void saveModels(combo, models)} renderModel={(model, index) => (
              <div className="flex items-center gap-1 px-2 py-1">
                <span className="w-7 shrink-0 text-right tabular-nums text-foreground-subtlest">{index + 1}.</span>
                <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={model}>
                  {model}
                </span>
                <Button size="sm" variant="ghost" className="h-6 px-2" disabled={!!busy || index === 0} onClick={() => void saveModels(combo, moveZaicodeComboModel(combo.models, model, -index))} title={fmt("zaicode.settings.router.pool.toTop")}>
                  ⤒
                </Button>
                <Button size="sm" variant="ghost" className="h-6 px-2" disabled={!!busy || index === 0} onClick={() => void saveModels(combo, moveZaicodeComboModel(combo.models, model, -1))} title={fmt("zaicode.settings.router.pool.up")}>
                  ↑
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2"
                  disabled={!!busy || index === combo.models.length - 1}
                  onClick={() => void saveModels(combo, moveZaicodeComboModel(combo.models, model, 1))}
                  title={fmt("zaicode.settings.router.pool.down")}
                >
                  ↓
                </Button>
                <Button size="sm" variant="ghost" className="h-6 px-2" disabled={!!busy} onClick={() => void saveModels(combo, combo.models.filter((item) => item !== model))} title={fmt("zaicode.settings.router.pool.removeFromPool")}>
                  ✕
                </Button>
              </div>
            )} />
            {combo.models.length === 0 ? <div className="px-2 py-1 text-foreground-subtlest">{fmt("zaicode.settings.router.pool.emptyHint")}</div> : null}
          </div>
          <div className="flex items-center gap-1">
            <input
              className={`${inputClass} flex-1 font-mono`}
              list={listId}
              value={adding}
              placeholder={fmt("zaicode.settings.router.pool.modelPlaceholder")}
              onChange={(event) => setAdding(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") add();
              }}
            />
            <datalist id={listId}>
              {modelIds.slice(0, 2000).map((id) => (
                <option key={id} value={id} />
              ))}
            </datalist>
            <Button size="sm" variant="secondary" disabled={!adding.trim()} onClick={add}>
              {fmt("zaicode.settings.router.pool.add")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

export function ZaicodeRouterPools() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  poolFmt = fmt;
  const combos = useZaicodeRouter((state) => state.combos);
  const models = useZaicodeRouter((state) => state.models);
  const [name, setName] = useState("");
  const modelIds = useMemo(() => models.map((model) => model.id).sort(), [models]);
  const create = () => {
    const trimmed = name.trim();
    if (!isZaicodeComboNameValid(trimmed)) {
      toast(fmt("zaicode.settings.router.poolNameRule"));
      return;
    }
    void zaicodeRouterChange(fmt("zaicode.settings.router.creatingPool"), { method: "POST", path: "/api/combos", body: { name: trimmed, models: [] } }).then((result) => {
      toast(result.ok ? fmt("zaicode.settings.router.poolCreated", { name: trimmed }) : result.message);
      if (result.ok) setName("");
    });
  };
  return (
    <div className="flex flex-col gap-2">
    <section className="flex flex-col gap-2 border border-border bg-card p-3 text-ui-base" data-zaicode-router-pools>
      <div>
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.router.title")}</h2>
        <p className="mt-0.5 max-w-[640px] text-foreground-subtle">{fmt("zaicode.settings.router.pool.intro")}</p>
      </div>
      {combos.map((combo) => (
        <PoolCard key={combo.id} combo={combo} modelIds={modelIds} />
      ))}
      <div className="flex items-center gap-1">
        <input className={inputClass} value={name} placeholder="NEWPOOL" onChange={(event) => setName(event.target.value)} onKeyDown={(event) => event.key === "Enter" && create()} />
        <Button size="sm" variant="secondary" disabled={!name.trim()} onClick={create}>
          {fmt("zaicode.settings.router.pool.createPool")}
        </Button>
      </div>
    </section>
    <ZaicodeRouterRecovery />
    </div>
  );
}
