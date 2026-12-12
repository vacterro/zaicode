import { useRef, useState } from "react";
import { ZaicodeSoundNormalizePanel } from "./ZaicodeSoundNormalizePanel.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeCustomSoundsStrip } from "./ZaicodeCustomSoundsStrip.js";
import { ZAICODE_SOUND_GLYPHS } from "./zaicodeSoundGlyphs.js";
import { ZaicodePoolControls, ZaicodePoolModeButton, ZaicodePoolSummary } from "./ZaicodeSoundPoolControls.js";
import { ZaicodeSoundConditionButton, ZaicodeSoundConditionRow } from "./ZaicodeSoundConditionControls.js";
import {
  Copy,
  Dot,
  Play,
  Square,
  Upload,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { ZaicodeSoundPicker } from "@/zaicode/ZaicodeSoundPicker.js";
import { ZaicodeAmbienceCompact, ZaicodeProblipPanel } from "@/zaicode/ZaicodeAudioPanels.js";
import { ZaicodeSoundOverlapSettings } from "@/settings/ZaicodeSoundOverlapSettings.js";
import {
  ZAICODE_SOUND_EVENTS,
  ZAICODE_SOUND_GAIN_MAX,
  ZAICODE_SOUND_GAIN_MIN,
  type ZaicodeSoundEventSetting,
  importZaicodeSoundFile,
  playZaicodeSound,
  readZaicodeCustomSoundNames,
  resetZaicodeSoundSettings,
  setAllZaicodeSoundEvents,
  setZaicodeSoundEvent,
  setZaicodeSoundSettings,
  stopAllZaicodeSounds,
  useZaicodeSoundSettings,
  zaicodeSoundDiagnostics,
  type ZaicodeSoundEventDef,
  type ZaicodeSoundGroup,
} from "@/zaicode/zaicodeSoundEvents.js";

function formatDb(value: number): string {
  const rounded = Math.round(value * 2) / 2;
  return `${rounded > 0 ? "+" : ""}${rounded} dB`;
}

/** The section name in the operator's language; the stored group id stays English. */
function zaicodeSoundGroupLabelId(group: ZaicodeSoundGroup): string {
  return `zaicode.settings.soundGroup.${group.toLowerCase()}`;
}

/**
 * FastPrompter's Sound Settings for ZAICODE: every action one row — on/off,
 * sound (type to filter the whole library), your own file, mix/cut, gain in
 * dB relative to the master volume (double-click = 0 dB) and a preview.
 */
export function ZaicodeSoundSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const settings = useZaicodeSoundSettings();
  const [filter, setFilter] = useState("");
  const [customNames, setCustomNames] = useState(() => readZaicodeCustomSoundNames());
  const importTarget = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const needle = filter.trim().toLowerCase();
  const rows = ZAICODE_SOUND_EVENTS.filter(
    (event) =>
      !needle ||
      fmt(event.labelId).toLowerCase().includes(needle) ||
      event.group.toLowerCase().includes(needle) ||
      fmt(zaicodeSoundGroupLabelId(event.group)).toLowerCase().includes(needle) ||
      event.id.includes(needle) ||
      (settings.events[event.id]?.sound ?? "").toLowerCase().includes(needle),
  );
  const groups = [...new Set(rows.map((row) => row.group))];

  return (
    <div className="flex flex-col gap-3" data-zaicode-sound-settings data-zaicode-help="sounds">
      <section className="border border-border bg-card p-3">
      <ZaicodeSoundNormalizePanel />
        <div className="flex flex-wrap items-center gap-3 text-ui-xs">
          <span className="text-ui-lg text-foreground">{fmt("zaicode.settings.soundSettings.title")}</span>
          <span className="text-foreground-subtle">{fmt("zaicode.settings.soundSettings.intro")}</span>
        </div>
        <ZaicodeCustomSoundsStrip />
        <div className="mt-2 grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2 text-ui-xs">
          <span className="text-foreground-subtle">{fmt("zaicode.settings.soundSettings.masterVolume")}</span>
          <input
            type="range"
            min={0}
            max={100}
            value={settings.masterVolume}
            onChange={(event) => setZaicodeSoundSettings({ masterVolume: Number(event.target.value) })}
          />
          <span className="w-10 text-right tabular-nums text-foreground">{settings.masterVolume}%</span>
          <span className="text-foreground-subtle">{fmt("zaicode.settings.soundSettings.muteEverything")}</span>
          <Switch checked={settings.muted} onCheckedChange={(muted) => setZaicodeSoundSettings({ muted })} />
          <span />
          <span className="text-foreground-subtle">{fmt("zaicode.settings.soundSettings.alsoFocused")}</span>
          <Switch
            checked={settings.whenFocused}
            onCheckedChange={(whenFocused) => setZaicodeSoundSettings({ whenFocused })}
          />
          <span />
          <ZaicodeSoundOverlapSettings />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={stopAllZaicodeSounds}>
            <Square className="size-3.5" />
            {fmt("zaicode.settings.soundSettings.stopAll")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setAllZaicodeSoundEvents(true)}>
            {fmt("zaicode.settings.soundSettings.enableAll")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setAllZaicodeSoundEvents(false)}>
            {fmt("zaicode.settings.soundSettings.disableAll")}
          </Button>
          <Button size="sm" variant="outline" onClick={resetZaicodeSoundSettings}>
            {fmt("zaicode.settings.soundSettings.resetDefaults")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void navigator.clipboard
                .writeText(zaicodeSoundDiagnostics())
                .then(() => toast(fmt("zaicode.settings.soundSettings.diagnosticsCopied")))
            }
          >
            <Copy className="size-3.5" />
            {fmt("zaicode.settings.soundSettings.copyDiagnostics")}
          </Button>
        </div>
      </section>

      <section className="border border-border bg-card p-3" data-zaicode-background-audio>
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="text-ui-lg text-foreground">{fmt("zaicode.settings.soundSettings.backgroundTitle")}</span>
          <span className="text-ui-xs text-foreground-subtle">{fmt("zaicode.settings.soundSettings.backgroundHint")}</span>
        </div>
        <div className="mt-2 grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="flex flex-col gap-1 border border-border p-2">
            <span className="text-ui-sm text-foreground">{fmt("zaicode.settings.soundSettings.problipTitle")}</span>
            <ZaicodeProblipPanel />
          </div>
          <div className="flex flex-col gap-1 border border-border p-2">
            <span className="text-ui-sm text-foreground">{fmt("zaicode.settings.soundSettings.ambienceTitle")}</span>
            <ZaicodeAmbienceCompact />
          </div>
        </div>
      </section>

      <section className="border border-border bg-card p-2">
        <input
          className="mb-2 w-full border border-border bg-background px-2 py-1 text-ui-xs text-foreground"
          placeholder={fmt("zaicode.settings.soundSettings.filterPlaceholder")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <div className="grid grid-cols-[18px_minmax(120px,1.2fr)_28px_minmax(120px,1fr)_22px_22px_58px_minmax(110px,1fr)_52px_34px_22px] items-center gap-x-1.5 gap-y-1 text-ui-xs">
          <span />
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.soundSettings.colEvent")}</span>
          <span className="text-center text-foreground-subtlest">{fmt("zaicode.settings.soundSettings.colOn")}</span>
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.soundSettings.colSound")}</span>
          <span />
          <span className="text-center text-foreground-subtlest" title={fmt("zaicode.settings.soundSettings.modeHint")}>1/N</span>
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.soundSettings.colMode")}</span>
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.soundSettings.colGain")}</span>
          <span />
          <span className="text-foreground-subtlest" title={fmt("zaicode.settings.soundSettings.whenHint")}>{fmt("zaicode.settings.soundSettings.colWhen")}</span>
          <span />
          {groups.map((group) => (
            <SoundGroup
              key={group}
              group={group}
              rows={rows.filter((row) => row.group === group)}
              settings={settings}
              customNames={customNames}
              onImport={(id) => {
                importTarget.current = id;
                fileInput.current?.click();
              }}
            />
          ))}
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".wav,.mp3,.ogg,audio/*"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            const id = importTarget.current;
            event.target.value = "";
            if (!file || !id) return;
            void importZaicodeSoundFile(id, file)
              .then(() => {
                setCustomNames(readZaicodeCustomSoundNames());
                // Hear the file that was just chosen, not whatever a pool would draw.
                playZaicodeSound(id, { preview: true, sound: `custom:${id}` });
              })
              .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error)));
          }}
        />
      </section>
    </div>
  );
}

function SoundGroup({

  group,
  rows,
  settings,
  customNames,
  onImport,
}: {
  group: ZaicodeSoundGroup;
  rows: readonly ZaicodeSoundEventDef[];
  settings: ReturnType<typeof useZaicodeSoundSettings>;
  customNames: Record<string, string>;
  onImport: (id: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const groupLabel = fmt(zaicodeSoundGroupLabelId(group));
  return (
    <>
      <span className="col-span-full mt-1 flex items-center gap-2 border-b border-border/60 pb-0.5 font-semibold text-foreground-subtle">
        <span className="min-w-0 flex-1">{groupLabel}</span>
        {/* SRC-060: a whole section (the 17-voice Orchestra) on or off in one click. */}
        {(["on", "off"] as const).map((state) => (
          <button
            key={state}
            type="button"
            className="border border-border px-1 font-normal leading-4 text-foreground-subtlest hover:bg-hover hover:text-foreground"
            title={fmt("zaicode.settings.soundSettings.groupAllTitle", { group: groupLabel, state })}
            data-zaicode-sound={state === "on" ? "ui.checkOn" : "ui.checkOff"}
            onClick={() => {
              for (const event of rows) setZaicodeSoundEvent(event.id, { enabled: state === "on" });
            }}
          >
            {state === "on" ? fmt("zaicode.settings.soundSettings.allOn") : fmt("zaicode.settings.soundSettings.allOff")}
          </button>
        ))}
      </span>
      {rows.map((event) => {
        const row = settings.events[event.id]!;
        const Glyph = ZAICODE_SOUND_GLYPHS[event.glyph] ?? Dot;
        return (
          <SoundRow
            key={event.id}
            event={event}
            row={row}
            Glyph={Glyph}
            ownFileLabel={customNames[event.id] ?? null}
            onImport={onImport}
          />
        );
      })}
    </>
  );
}

function SoundRow({

  event,
  row,
  Glyph,
  ownFileLabel,
  onImport,
}: {
  event: ZaicodeSoundEventDef;
  row: ZaicodeSoundEventSetting;
  Glyph: LucideIcon;
  ownFileLabel: string | null;
  onImport: (id: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [conditionsOpen, setConditionsOpen] = useState(false);
  return (
    <>
      <Glyph className={cn("size-3.5", row.enabled ? "text-foreground-subtle" : "text-foreground-subtlest")} />
      <span className={cn("truncate", row.enabled ? "text-foreground" : "text-foreground-subtlest")} title={fmt(event.hintId)}>
        {fmt(event.labelId)}
      </span>
      <Checkbox
        className="mx-auto"
        checked={row.enabled}
        onCheckedChange={(val) => setZaicodeSoundEvent(event.id, { enabled: Boolean(val) })}
        aria-label={fmt("zaicode.settings.soundSettings.eventOnAria", { label: fmt(event.labelId) })}
      />
      {row.soundMode === "pool" ? (
        <ZaicodePoolSummary row={row} />
      ) : (
        <ZaicodeSoundPicker
          className="min-w-0"
          value={row.sound}
          allowDefault
          ownFileLabel={ownFileLabel}
          previewGainDb={row.gainDb}
          onImportOwn={() => onImport(event.id)}
          onChange={(sound) => {
            setZaicodeSoundEvent(event.id, { sound });
            playZaicodeSound(event.id, { preview: true, sound });
          }}
        />
      )}
      <button
        type="button"
        className="flex size-5 items-center justify-center border border-border text-foreground-subtle hover:bg-hover hover:text-foreground"
        title={fmt("zaicode.settings.soundSettings.ownFileTitle")}
        onClick={() => onImport(event.id)}
      >
        <Upload className="size-3" />
      </button>
      <ZaicodePoolModeButton event={event} row={row} />
      <div className="flex gap-px">
        {(["overlay", "replace"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            title={mode === "overlay" ? fmt("zaicode.settings.soundSettings.mixTitle") : fmt("zaicode.settings.soundSettings.cutTitle")}
            className={cn(
              "flex-1 border px-0.5 text-[10px]",
              row.mode === mode
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                : "border-border text-foreground-subtlest hover:text-foreground",
            )}
            onClick={() => setZaicodeSoundEvent(event.id, { mode })}
          >
            {mode === "overlay" ? fmt("zaicode.settings.soundSettings.mixWord") : fmt("zaicode.settings.soundSettings.cutWord")}
          </button>
        ))}
      </div>
      <input
        type="range"
        min={ZAICODE_SOUND_GAIN_MIN}
        max={ZAICODE_SOUND_GAIN_MAX}
        step={0.5}
        value={row.gainDb}
        title={fmt("zaicode.settings.soundSettings.gainTitle")}
        onChange={(change) => setZaicodeSoundEvent(event.id, { gainDb: Number(change.target.value) })}
        onMouseUp={() => playZaicodeSound(event.id, { preview: true })}
        onDoubleClick={() => setZaicodeSoundEvent(event.id, { gainDb: 0 })}
      />
      <span className="text-right tabular-nums text-foreground-subtle">
        {formatDb(row.gainDb)}
        {row.normalizeDb !== 0 ? (
          <span title={fmt("zaicode.settings.soundSettings.compensationTitle", { db: formatDb(row.normalizeDb) })} className="ml-1 text-foreground-subtlest">
            ({row.normalizeDb > 0 ? "+" : ""}
            {row.normalizeDb})
          </span>
        ) : null}
      </span>
      <ZaicodeSoundConditionButton event={event} row={row} open={conditionsOpen} onToggle={() => setConditionsOpen((open) => !open)} />
      <button
        type="button"
        className="flex size-5 items-center justify-center border border-border text-foreground-subtle hover:bg-hover hover:text-foreground"
        title={fmt("zaicode.settings.soundSettings.previewTitle")}
        onClick={() => playZaicodeSound(event.id, { preview: true })}
      >
        <Play className="size-3" />
      </button>
      {/* Last on purpose: the eleven columns above must line up with the header, and this full-width
          sub-row (drawn only for a pool) wraps onto its own line below them. */}
      <ZaicodePoolControls event={event} row={row} />
      {conditionsOpen ? <ZaicodeSoundConditionRow event={event} row={row} /> : null}
    </>
  );
}
