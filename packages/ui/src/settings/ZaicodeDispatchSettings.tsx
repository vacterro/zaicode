import { useState } from "react";
import { GripVertical } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { ZaicodePrefSegment } from "@/zaicode/ZaicodePrefControls.js";
import { SortableProviderModelList } from "./model-provider-section/SortableProviderModelList.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZAICODE_DISPATCH_DEFAULT_LAUNCHERS,
  useZaicodeDispatch,
  type ZaicodeDispatchLauncher,
  type ZaicodeDispatchWhere,
} from "@/zaicode/zaicodeDispatch.js";

/**
 * Settings -> Workers & terminal -> Dispatch: where Dispatch opens things and
 * the operator's own launchers (label, tile text, command line).
 */
export function ZaicodeDispatchSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeDispatch();
  const [draft, setDraft] = useState<Omit<ZaicodeDispatchLauncher, "id">>({ label: "", short: "", command: "" });

  const replace = (index: number, patch: Partial<ZaicodeDispatchLauncher>) =>
    prefs.update({
      launchers: prefs.launchers.map((launcher, at) => (at === index ? { ...launcher, ...patch } : launcher)),
    });
  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= prefs.launchers.length) return;
    const next = [...prefs.launchers];
    [next[index], next[target]] = [next[target]!, next[index]!];
    prefs.update({ launchers: next });
  };
  const inputClass = "min-w-0 border border-border bg-background px-1 py-0.5 text-foreground";

  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs" data-zaicode-dispatch-settings>
      <div>
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.dispatch.title")}</h2>
        <p className="mt-1 max-w-[580px] text-foreground-subtle">{fmt("zaicode.settings.dispatch.intro")}</p>
      </div>
      <ZaicodePrefSegment<ZaicodeDispatchWhere>
        label={fmt("zaicode.settings.dispatch.opensIn")}
        value={prefs.where}
        onChange={(where) => prefs.update({ where })}
        options={[
          { value: "external", label: fmt("zaicode.settings.dispatch.ownWindow") },
          { value: "panel", label: fmt("zaicode.settings.dispatch.workersPanel") },
          { value: "window", label: fmt("zaicode.settings.dispatch.inAppWindow") },
        ]}
      />
      <div className="flex flex-col gap-1">
        <SortableProviderModelList modelIds={prefs.launchers.map((launcher) => launcher.id)} dragLabel={fmt("zaicode.settings.dispatch.dragReorder")} onReorder={(ids) => prefs.update({ launchers: ids.map((id) => prefs.launchers.find((launcher) => launcher.id === id)!) })} renderModel={(_id, index) => {
          const launcher = prefs.launchers[index]!;
          return <div className="grid grid-cols-[1rem_4rem_7rem_1fr_auto] items-center gap-1 py-1">
            <GripVertical className="size-4 text-foreground-subtle" aria-hidden="true" />
            <input className={inputClass} value={launcher.short} maxLength={4} aria-label={fmt("zaicode.settings.dispatch.tileText")} onChange={(event) => replace(index, { short: event.target.value })} />
            <input className={inputClass} value={launcher.label} aria-label={fmt("zaicode.settings.dispatch.name")} onChange={(event) => replace(index, { label: event.target.value })} />
            <input
              className={`${inputClass} font-mono`}
              value={launcher.command}
              placeholder={fmt("zaicode.settings.dispatch.plainTerminal")}
              aria-label={fmt("zaicode.settings.dispatch.commandLine")}
              onChange={(event) => replace(index, { command: event.target.value })}
            />
            <span className="flex gap-px">
              <Button type="button" size="sm" variant="ghost" className="h-5 px-1" onClick={() => move(index, -1)} aria-label={fmt("zaicode.settings.dispatch.moveUp")}>
                ↑
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-5 px-1" onClick={() => move(index, 1)} aria-label={fmt("zaicode.settings.dispatch.moveDown")}>
                ↓
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-5 px-1"
                onClick={() => prefs.update({ launchers: prefs.launchers.filter((_, at) => at !== index) })}
                aria-label={fmt("zaicode.settings.dispatch.removeLauncher", { label: launcher.label })}
              >
                ✕
              </Button>
            </span>
          </div>;
        }} />
        <div className="grid grid-cols-[4rem_7rem_1fr_auto] items-center gap-1 border-t border-border pt-1">
          <input className={inputClass} value={draft.short} maxLength={4} placeholder="GM" onChange={(event) => setDraft({ ...draft, short: event.target.value })} />
          <input className={inputClass} value={draft.label} placeholder="Gemini" onChange={(event) => setDraft({ ...draft, label: event.target.value })} />
          <input
            className={`${inputClass} font-mono`}
            value={draft.command}
            placeholder="gemini --yolo"
            onChange={(event) => setDraft({ ...draft, command: event.target.value })}
          />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-5 px-2"
            disabled={!draft.label.trim()}
            onClick={() => {
              prefs.update({ launchers: [...prefs.launchers, { ...draft, id: `launcher-${Date.now()}` }] });
              setDraft({ label: "", short: "", command: "" });
            }}
          >
            {fmt("zaicode.settings.dispatch.add")}
          </Button>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="self-start"
        onClick={() => prefs.update({ launchers: [...ZAICODE_DISPATCH_DEFAULT_LAUNCHERS] })}
      >
        {fmt("zaicode.settings.dispatch.resetLaunchers")}
      </Button>
    </section>
  );
}
