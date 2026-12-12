import { useEffect, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Switch } from "@/components/ui/switch.js";
import {
  findZaicodeHotkeyConflicts,
  resetZaicodeHotkeys,
  setZaicodeHotkeyBinding,
  setZaicodeHotkeySettings,
  useZaicodeHotkeySettings,
  zaicodeBindingFromEvent,
  zaicodeHotkeyAction,
  ZAICODE_HOTKEY_ACTIONS,
  type ZaicodeFKeysMode,
  type ZaicodeHotkeyAction,
} from "@/zaicode/zaicodeHotkeys.js";
import { useZaicodeGlobalHotkeyStatus } from "@/zaicode/ZaicodeAppRuntime.js";
import { openZaicodeSettings } from "@/zaicode/zaicodeActions.js";
import { ZaicodeFancyZonesSettings } from "./ZaicodeFancyZonesSettings.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * FastPrompter's "Configure Hotkeys", for ZAICODE: Global (work anywhere),
 * In-app, and the F-keys block. Every action has two bindings; Bind listens
 * for the next combination (Esc cancels, Backspace clears).
 */

type Tab = "global" | "app" | "fkeys";

function BindingCell({ id, slot, value }: { id: string; slot: 0 | 1; value: string }) {
  const { intl } = useZCodeIntl();
  const [listening, setListening] = useState(false);
  useEffect(() => {
    if (!listening) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setListening(false);
        return;
      }
      if (event.key === "Backspace" && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        setZaicodeHotkeyBinding(id, slot, "");
        setListening(false);
        return;
      }
      const binding = zaicodeBindingFromEvent(event);
      if (!binding) return; // a bare modifier: keep listening
      setZaicodeHotkeyBinding(id, slot, binding);
      setListening(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [id, listening, slot]);
  return (
    <span className="flex items-center gap-1" {...(listening ? { "data-zaicode-hotkey-recording": "" } : {})}>
      <span
        className={cn(
          "min-w-[92px] border px-1 py-px text-center tabular-nums",
          listening ? "border-[var(--zaicode-highlight,#f0c040)] text-[#f0c850]" : "border-border text-foreground",
          !value && !listening && "text-foreground-subtlest",
        )}
      >
        {listening ? intl.formatMessage({ id: "zaicode.settings.hotkeys.pressKeys" }) : value || "—"}
      </span>
      <button
        type="button"
        className="border border-border bg-card px-1 leading-4 text-foreground hover:bg-hover"
        title={intl.formatMessage({ id: "zaicode.settings.hotkeys.pressNextTitle" })}
        onClick={() => setListening((current) => !current)}
      >
        {listening ? "…" : intl.formatMessage({ id: "zaicode.settings.hotkeys.bind" })}
      </button>
      {value ? (
        <button type="button" className="px-0.5 text-foreground-subtlest hover:text-foreground" title={intl.formatMessage({ id: "zaicode.settings.hotkeys.clearTitle" })} onClick={() => setZaicodeHotkeyBinding(id, slot, "")}>
          ✕
        </button>
      ) : null}
    </span>
  );
}

function ActionRows({ actions }: { actions: readonly ZaicodeHotkeyAction[] }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const settings = useZaicodeHotkeySettings();
  const status = useZaicodeGlobalHotkeyStatus();
  const groups = [...new Set(actions.map((action) => action.group))];
  return (
    <div className="flex flex-col gap-2">
      {groups.map((group) => (
        <div key={group} className="flex flex-col gap-1">
          <span className="border-b border-border/60 text-foreground-subtle">{fmt(`zaicode.settings.hotkeyGroup.${group.toLowerCase()}`)}</span>
          {actions
            .filter((action) => action.group === group)
            .map((action) => {
              const row = settings.bindings[action.id] ?? ["", ""];
              const state = action.scope === "global" && (row[0] || row[1]) ? status[action.id] : undefined;
              return (
                <div key={action.id} className="grid grid-cols-[minmax(160px,1fr)_auto_auto_70px] items-center gap-2">
                  <span className="min-w-0" title={fmt(action.hintId)}>
                    <span className="text-foreground">{fmt(action.labelId)}</span>
                    <span className="block truncate text-[10px] text-foreground-subtlest">{fmt(action.hintId)}</span>
                  </span>
                  <BindingCell id={action.id} slot={0} value={row[0]} />
                  <BindingCell id={action.id} slot={1} value={row[1]} />
                  <span
                    className={cn(
                      "text-[10px]",
                      state === "ok" ? "text-[#8fd46a]" : state === "taken" ? "text-[#ff9a66]" : state === "invalid" ? "text-[#ff7b6b]" : "text-foreground-subtlest",
                    )}
                    title={state === "taken" ? fmt("zaicode.settings.hotkeys.takenTitle") : undefined}
                  >
                    {state === "ok" ? fmt("zaicode.settings.hotkeys.active") : state === "taken" ? fmt("zaicode.settings.hotkeys.taken") : state === "invalid" ? fmt("zaicode.settings.hotkeys.notValid") : ""}
                  </span>
                </div>
              );
            })}
        </div>
      ))}
    </div>
  );
}

const FKEY_MODES: readonly { value: ZaicodeFKeysMode; labelId: string; hintId: string }[] = [
  { value: "off", labelId: "zaicode.settings.hotkeys.fkeysOffLabel", hintId: "zaicode.settings.hotkeys.fkeysOffHint" },
  { value: "projects", labelId: "zaicode.settings.hotkeys.fkeysProjectsLabel", hintId: "zaicode.settings.hotkeys.fkeysProjectsHint" },
  { value: "sessions", labelId: "zaicode.settings.hotkeys.fkeysSessionsLabel", hintId: "zaicode.settings.hotkeys.fkeysSessionsHint" },
];

export function ZaicodeHotkeysSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const settings = useZaicodeHotkeySettings();
  const [tab, setTab] = useState<Tab>("app");
  const conflicts = findZaicodeHotkeyConflicts(settings);
  const name = (id: string) => {
    if (id.startsWith("fkeys.")) return fmt("zaicode.settings.hotkeys.fkeysName").replace("{name}", id.slice(6));
    const found = zaicodeHotkeyAction(id);
    return found ? fmt(found.labelId) : id;
  };
  return (
    <div className="flex flex-col gap-3 text-ui-xs" data-zaicode-hotkeys-settings data-zaicode-help="hotkeys">
      <section className="border border-border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.hotkeys.title")}</h2>
            <p className="text-foreground-subtle">{fmt("zaicode.settings.hotkeys.intro")}</p>
          </div>
          <label className="flex items-center gap-2 text-foreground">
            {fmt("zaicode.settings.hotkeys.allEnabled")}
            <Switch checked={settings.enabled} onCheckedChange={(enabled) => setZaicodeHotkeySettings({ enabled })} />
          </label>
        </div>
        {conflicts.length > 0 ? (
          <div className="mt-2 border border-[#ff9a66]/60 px-2 py-1 text-[#ff9a66]">
            {conflicts.map((conflict) => (
              <div key={conflict.binding}>
                {conflict.binding}:{" "}
                {[...conflict.actions.map(name), ...(conflict.upstream ? [fmt("zaicode.settings.hotkeys.upstream").replace("{name}", conflict.upstream)] : [])].join(" + ")}
              </div>
            ))}
            <div className="text-foreground-subtlest">{fmt("zaicode.settings.hotkeys.conflictNote")}</div>
          </div>
        ) : null}
        <div className="mt-2 flex flex-wrap gap-2">
          {(
            ([
              ["global", "zaicode.settings.hotkeys.globalTab"],
              ["app", "zaicode.settings.hotkeys.appTab"],
              ["fkeys", "zaicode.settings.hotkeys.fkeysTab"],
            ] as const)
          ).map(([id, labelId]) => (
            <button
              key={id}
              type="button"
              className={cn(
                "border px-2 py-0.5",
                tab === id ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground" : "border-border text-foreground-subtle hover:bg-hover",
              )}
              onClick={() => setTab(id)}
            >
              {fmt(labelId)}
            </button>
          ))}
          <span className="flex-1" />
          <button type="button" className="border border-border px-2 text-foreground-subtle hover:bg-hover" onClick={resetZaicodeHotkeys}>
            {fmt("zaicode.settings.hotkeys.resetDefaults")}
          </button>
          <button type="button" className="border border-border px-2 text-foreground-subtle hover:bg-hover" onClick={() => openZaicodeSettings("shortcuts")}>
            {fmt("zaicode.settings.hotkeys.otherShortcuts")}
          </button>
        </div>
      </section>
      <section className="border border-border bg-card p-3">
        {tab === "global" ? (
          <>
            <p className="mb-2 text-foreground-subtle">{fmt("zaicode.settings.hotkeys.globalIntro")}</p>
            <ActionRows actions={ZAICODE_HOTKEY_ACTIONS.filter((action) => action.scope === "global")} />
          </>
        ) : null}
        {tab === "app" ? <ActionRows actions={ZAICODE_HOTKEY_ACTIONS.filter((action) => action.scope === "app")} /> : null}
        {tab === "fkeys" ? (
          <div className="flex flex-col gap-2">
            <p className="text-foreground-subtle">{fmt("zaicode.settings.hotkeys.fkeysIntro")}</p>
            {FKEY_MODES.map((mode) => (
              <label key={mode.value} className="flex items-start gap-2 text-foreground">
                <input type="radio" name="zaicode-fkeys" checked={settings.fKeys === mode.value} onChange={() => setZaicodeHotkeySettings({ fKeys: mode.value })} />
                <span>
                  {fmt(mode.labelId)}
                  <span className="block text-foreground-subtlest">{fmt(mode.hintId)}</span>
                </span>
              </label>
            ))}
          </div>
        ) : null}
      </section>
      <ZaicodeFancyZonesSettings />
    </div>
  );
}
