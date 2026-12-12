import { useEffect, useMemo, useRef, useState } from "react";
import { Download, RefreshCw, Trash2, Undo2, Upload } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { downloadZaicodeTextFile, pickZaicodeJsonFile } from "@/zaicode/zaicodeFiles.js";
import {
  adoptPresetFile,
  applyPreset,
  describeOutcome,
  exportPresetText,
  previewPresetFile,
  refreshPreset,
  resetSection,
  saveCurrentPreset,
  undoLastApply,
  type ApplyOutcome,
  type ImportPreview,
  type PresetEnv,
} from "@/zaicode/zaicodePresetApply.js";
import { placeExportedPreset, type PresetFolder } from "@/zaicode/zaicodeCustomPresets.js";
import { cleanPresetName, presetFilePrefix, type ZaicodePreset } from "@/zaicode/zaicodePresetFile.js";
import { missingSoundsNote, presetMeta } from "@/zaicode/zaicodePresetLabels.js";
import { zaicodePresetSection, type ZaicodePresetSectionId } from "@/zaicode/zaicodePresetSections.js";
import {
  ZAICODE_PRESETS_MAX_PER_SECTION,
  addZaicodePreset,
  presetsOfSection,
  removeZaicodePreset,
  renameZaicodePreset,
  replaceZaicodePreset,
  useZaicodePresets,
} from "@/zaicode/zaicodePresetStore.js";
import { ZaicodePresetFolderList } from "./ZaicodePresetFolderList.js";
import { ZaicodePresetImportPreview } from "./ZaicodePresetImportPreview.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Presets for one Settings page (T-125), the panel inside the menu: save what the page is set to now under a
 * name, switch between saved sets with a click, export one as a file (own sound files travel inside it) and
 * import a file somebody sent. Applying always leaves a way back: one Undo per page, applied live.
 *
 * Every destructive click (replace a preset, delete it, reset the page) asks twice: the first click arms the
 * button for a few seconds. No dialogs, nothing to dismiss.
 */

const button = "flex items-center gap-1 border border-border px-1.5 py-px text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-40";
const armedButton = "flex items-center gap-1 border border-red-500/70 px-1.5 py-px text-ui-xs text-red-500 hover:bg-hover disabled:opacity-40";

interface Say {
  tone: "ok" | "warn";
  text: string;
  /** A file saved in the presets folder: the message offers to show it there. */
  file?: string;
}

/** A destructive button asks twice: the first click arms it for a few seconds. */
function useArmed(): [string | null, (key: string | null) => void] {
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(null), 4000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return [armed, setArmed];
}

function PresetRow({
  preset,
  busy,
  armed,
  onArm,
  onApply,
  onUpdate,
  onExport,
  onDelete,
  onRename,
}: {
  preset: ZaicodePreset;
  busy: boolean;
  armed: string | null;
  onArm: (key: string | null) => void;
  onApply: () => void;
  onUpdate: () => void;
  onExport: () => void;
  onDelete: () => void;
  onRename: (name: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [draft, setDraft] = useState<string | null>(null);
  // Escape leaves through a real blur (deterministic while the input is still there); this says "do not rename".
  const cancelled = useRef(false);
  const updateKey = `update:${preset.id}`;
  const deleteKey = `delete:${preset.id}`;
  return (
    <div role="listitem" className="flex items-center gap-1 border-b border-border/50 py-1 last:border-b-0" data-zaicode-preset={preset.id}>
      <div className="min-w-0 flex-1">
        {draft !== null ? (
          <input
            autoFocus
            value={draft}
            maxLength={60}
            aria-label={fmt("zaicode.settings.preset.presetName")}
            className="w-full border border-border bg-background px-1 text-foreground"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
              if (!cancelled.current) onRename(draft);
              setDraft(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                cancelled.current = true;
                event.currentTarget.blur();
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="block w-full truncate text-left text-foreground hover:underline"
            title={fmt("zaicode.settings.preset.clickRename")}
            onClick={() => {
              cancelled.current = false;
              setDraft(preset.name);
            }}
          >
            {preset.name}
          </button>
        )}
        <div className="truncate text-foreground-subtlest">{presetMeta(preset)}</div>
      </div>
      <button type="button" className={button} disabled={busy} title={fmt("zaicode.settings.preset.putInPlace")} onClick={onApply}>
        {fmt("zaicode.settings.preset.apply")}
      </button>
      <button
        type="button"
        className={armed === updateKey ? armedButton : button}
        disabled={busy}
        aria-label={fmt("zaicode.settings.preset.replaceLabel", { name: preset.name })}
        title={fmt("zaicode.settings.preset.replaceHint")}
        onClick={() => (armed === updateKey ? (onArm(null), onUpdate()) : onArm(updateKey))}
      >
        {armed === updateKey ? fmt("zaicode.settings.preset.replaceQ") : <RefreshCw className="size-3" />}
      </button>
      <button type="button" className={button} disabled={busy} aria-label={fmt("zaicode.settings.preset.exportLabel", { name: preset.name })} title={fmt("zaicode.settings.preset.saveAsFile")} onClick={onExport}>
        <Download className="size-3" />
      </button>
      <button
        type="button"
        className={armed === deleteKey ? armedButton : button}
        disabled={busy}
        aria-label={fmt("zaicode.settings.preset.deleteLabel", { name: preset.name })}
        title={fmt("zaicode.settings.preset.deleteTitle")}
        onClick={() => (armed === deleteKey ? (onArm(null), onDelete()) : onArm(deleteKey))}
      >
        {armed === deleteKey ? fmt("zaicode.settings.preset.deleteQ") : <Trash2 className="size-3" />}
      </button>
    </div>
  );
}

/**
 * The panel takes its environment as a prop, so it renders and runs without a window behind it (tests pass a
 * memory one); ZaicodePresetsMenu hands it the real one.
 */
export function ZaicodePresetsPanel({
  section,
  env,
  prune,
  folder = null,
}: {
  section: ZaicodePresetSectionId;
  env: PresetEnv;
  prune: () => Promise<void>;
  /** The customization folder's presets folder (desktop only): exports land there, imports can read from it. */
  folder?: PresetFolder | null;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const titleRaw = zaicodePresetSection(section)?.title ?? section;
  const title = titleRaw;
  const all = useZaicodePresets((state) => state.presets);
  const undo = useZaicodePresets((state) => state.undos[section] ?? null);
  const presets = useMemo(() => presetsOfSection(all, section), [all, section]);
  const [name, setName] = useState("");
  const [message, setMessage] = useState<Say | null>(null);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useArmed();
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewName, setPreviewName] = useState("");

  const say = (tone: Say["tone"], text: string, file?: string) => setMessage(file ? { tone, text, file } : { tone, text });
  const full = () => say("warn", fmt("zaicode.settings.preset.atMost", { title, max: ZAICODE_PRESETS_MAX_PER_SECTION }));
  const saidOutcome = (done: string, outcome: ApplyOutcome) => {
    // Presets update the existing window; report the outcome beside the control that applied it.
    if (outcome.live) say(outcome.missing.length > 0 ? "warn" : "ok", describeOutcome(done, outcome));
  };

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      say("warn", fmt("zaicode.settings.preset.didNotWork", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      // Sounds that no preset and no undo record needs any more (a cancelled save, a deleted preset) go now,
      // while the buttons are still off: a save that starts during the clean-up could lose its own sound.
      await prune().catch(() => undefined);
      setBusy(false);
    }
  }

  const save = () =>
    run(async () => {
      const { preset, missing } = await saveCurrentPreset(env, section, cleanPresetName(name, `${title} preset`));
      const added = addZaicodePreset(preset);
      if (!added) return full();
      setName("");
      say(
        added.stored && missing.length === 0 ? "ok" : "warn",
        `${fmt("zaicode.settings.preset.savedQuote", { name: added.preset.name })}${missingSoundsNote(missing, "saved")}${added.stored ? "" : fmt("zaicode.settings.preset.sessionOnlyNote")}`,
      );
    });

  const apply = (preset: ZaicodePreset) =>
    run(async () => saidOutcome(fmt("zaicode.settings.preset.appliedQuote", { name: preset.name }), await applyPreset(env, preset)));

  const update = (preset: ZaicodePreset) =>
    run(async () => {
      const { preset: next, missing } = await refreshPreset(env, preset);
      replaceZaicodePreset(next);
      say(missing.length > 0 ? "warn" : "ok", `${fmt("zaicode.settings.preset.holdsWhat", { name: preset.name, title })}${missingSoundsNote(missing, "saved")}`);
    });

  const exportOne = (preset: ZaicodePreset) =>
    run(async () => {
      const { fileName, text, missing } = await exportPresetText(env, preset);
      const placed = await placeExportedPreset(folder, fileName, text, downloadZaicodeTextFile);
      const tone = missing.length > 0 ? "warn" : "ok";
      const notes = missingSoundsNote(missing, "exported");
      if (placed.where === "folder") return say(tone, fmt("zaicode.settings.preset.savedInFolder", { name: preset.name, file: placed.name }) + notes, placed.name);
      const why = placed.fallback ? fmt("zaicode.settings.preset.downloadedInstead") : "";
      say(placed.fallback ? "warn" : tone, `${fmt("zaicode.settings.preset.savedAs", { name: preset.name, file: fileName })}${why}${notes}`);
    });

  const remove = (preset: ZaicodePreset) =>
    run(async () => {
      removeZaicodePreset(preset.id);
      say("ok", fmt("zaicode.settings.preset.deletedQuote", { name: preset.name }));
    });

  const showText = (text: string) => {
    const read = previewPresetFile(env, text);
    if (!read.ok) return say("warn", read.error);
    const target = read.preview.file.section;
    if (target !== section) {
      const other = zaicodePresetSection(target)?.title ?? target;
      return say("warn", fmt("zaicode.settings.preset.wrongPage", { other }));
    }
    setMessage(null);
    setPreviewName(read.preview.file.name);
    setPreview(read.preview);
  };

  const pick = () => pickZaicodeJsonFile(showText);

  const pickFromFolder = (name: string) =>
    run(async () => {
      const text = await folder?.read(name);
      if (text === null || text === undefined) return say("warn", fmt("zaicode.settings.preset.couldNotRead", { name }));
      showText(text);
    });

  const adopt = (thenApply: boolean) =>
    run(async () => {
      if (!preview) return;
      const { preset, notes } = await adoptPresetFile(env, preview.file, cleanPresetName(previewName, preview.file.name));
      const added = addZaicodePreset(preset);
      if (!added) return full();
      setPreview(null);
      const problems = notes.length > 0 ? ` ${notes.join(" ")}` : "";
      if (!thenApply) return say(notes.length > 0 ? "warn" : "ok", `${fmt("zaicode.settings.preset.addedToList", { name: added.preset.name })}${problems}`);
      saidOutcome(fmt("zaicode.settings.preset.addedApplied", { name: added.preset.name }), await applyPreset(env, added.preset));
    });

  const reset = () => run(async () => saidOutcome(fmt("zaicode.settings.preset.resetDefaultsDone", { title }), await resetSection(env, section)));

  const takeBack = () =>
    run(async () => {
      const outcome = await undoLastApply(env, section);
      if (outcome) saidOutcome(fmt("zaicode.settings.preset.undid", { label: undo?.label ?? fmt("zaicode.settings.preset.lastChange") }), outcome);
    });

  return (
    <div className="flex flex-col gap-2 text-ui-xs" data-zaicode-presets-panel={section}>
      <div>
        <div className="text-ui-base text-foreground">{fmt("zaicode.settings.preset.panelTitle", { title })}</div>
        <p className="mt-0.5 text-foreground-subtle">
          {fmt("zaicode.settings.preset.panelIntro")}
          {section === "zaicodeSounds" ? fmt("zaicode.settings.preset.soundsTravel") : ""}
        </p>
      </div>
      {preview ? (
        <ZaicodePresetImportPreview
          preview={preview}
          sectionTitle={title}
          name={previewName}
          busy={busy}
          onName={setPreviewName}
          onAdd={() => void adopt(false)}
          onAddAndApply={() => void adopt(true)}
          onCancel={() => setPreview(null)}
        />
      ) : (
        <>
          <form
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <input
              value={name}
              maxLength={60}
              aria-label={fmt("zaicode.settings.preset.newNameLabel")}
              placeholder={fmt("zaicode.settings.preset.newNamePlaceholder")}
              className="min-w-0 flex-1 border border-border bg-background px-1 py-px text-foreground"
              onChange={(event) => setName(event.target.value)}
            />
            <button type="submit" className={button} disabled={busy} title={fmt("zaicode.settings.preset.saveCurrent")}>
              {fmt("zaicode.settings.preset.saveCurrentButton")}
            </button>
          </form>
          {message ? (
            <div role="status" className={cn("border bg-background px-2 py-1 text-foreground", message.tone === "warn" ? "border-amber-500/70" : "border-border")}>
              {message.text}
              {message.file && folder ? (
                <button type="button" className={cn(button, "mt-1")} onClick={() => folder.show(message.file!)}>
                  {fmt("zaicode.settings.preset.showInFolder")}
                </button>
              ) : null}
            </div>
          ) : null}
          <div role="list" className="flex max-h-72 flex-col overflow-y-auto border-y border-border/50">
            {presets.length === 0 ? (
              <div className="py-2 text-foreground-subtlest">{fmt("zaicode.settings.preset.noPresetsYet")}</div>
            ) : (
              presets.map((preset) => (
                <PresetRow
                  key={preset.id}
                  preset={preset}
                  busy={busy}
                  armed={armed}
                  onArm={setArmed}
                  onApply={() => void apply(preset)}
                  onUpdate={() => void update(preset)}
                  onExport={() => void exportOne(preset)}
                  onDelete={() => void remove(preset)}
                  onRename={(next) => renameZaicodePreset(preset.id, next)}
                />
              ))
            )}
          </div>
          {folder ? <ZaicodePresetFolderList folder={folder} prefix={presetFilePrefix(section)} disabled={busy} onPick={(name) => void pickFromFolder(name)} /> : null}
          <div className="flex flex-wrap items-center gap-1">
            <button type="button" className={button} disabled={busy} onClick={pick}>
              <Upload className="size-3" />
              {fmt("zaicode.settings.preset.importFile")}
            </button>
            <button
              type="button"
              className={armed === "reset" ? armedButton : button}
              disabled={busy}
              title={fmt("zaicode.settings.preset.resetAllTitle", { title })}
              onClick={() => (armed === "reset" ? (setArmed(null), void reset()) : setArmed("reset"))}
            >
              {armed === "reset" ? fmt("zaicode.settings.preset.clickAgainReset") : fmt("zaicode.settings.preset.resetDefaults")}
            </button>
            {undo ? (
              <button type="button" className={cn(button, "ml-auto max-w-[14rem]")} disabled={busy} title={fmt("zaicode.settings.preset.putBackTitle")} onClick={() => void takeBack()}>
                <Undo2 className="size-3 shrink-0" />
                <span className="truncate">{fmt("zaicode.settings.preset.undoLabel", { label: undo.label })}</span>
              </button>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
