import { useRef, useState } from "react";
import { Download, RotateCcw, Save, Trash2, Upload } from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { ZaicodeNameField } from "@/zaicode/ZaicodeNameField.js";
import { ZaicodePrefCheck } from "@/zaicode/ZaicodePrefControls.js";
import { useZaicodeSessionText } from "@/zaicode/zaicodeSessionText.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { describeZaicodeSessionTextDocument, parseZaicodeSessionTextDocument, zaicodeSessionTextErrorText } from "@/zaicode/zaicodeSessionTextDocument.js";
import {
  ZAICODE_SESSION_TEXT_ELEMENTS,
  type ZaicodeSessionTextElement,
  type ZaicodeSessionTextPrefs,
  type ZaicodeTextStyle,
} from "@/zaicode/zaicodeSessionTextModel.js";
import { ZAICODE_SESSION_TEXT_BUILT_INS, type ZaicodeSessionTextPreset } from "@/zaicode/zaicodeSessionTextPresets.js";
import {
  ZaicodeRuleEditor,
  ZaicodeSessionTextExtras,
  ZaicodeTextStyleEditor,
  ZaicodeUserTextEditor,
} from "./ZaicodeSessionTextEditors.js";

/**
 * Settings -> Session text (SRC-062): "full control over the main text in
 * sessions, like in Word". Pick an element on the left, shape it in the
 * middle, see a real agent answer change on the right.
 *
 * Wave 2: the screen edits a DRAFT. Edits show at once, the bar says
 * Unsaved, and Save persists — or says why it could not. Reopening Settings
 * reads what is stored, never what this component happened to be holding.
 * Export and Import move one versioned artifact holding every Session text
 * setting, and Import says what it is about to replace before it does.
 */

const EN_SAMPLE = `# Heading 1 — the plan
Here is the **main point** the agent stresses, a word in *italics*, something ~~crossed out~~, a [link to the docs](https://example.com) and a \`functionName()\` in the text.

## Heading 2 — what changed
1. First step, with **bold** inside
2. Second step
   - a nested bullet
   - another one

### Heading 3 — details
> A quote: the agent cites what you wrote before.

| File | Added | Removed |
| --- | ---: | ---: |
| sidebar.tsx | +12 | -3 |
| README.md | +4 | -0 |

---

#### Heading 4
##### Heading 5
###### Heading 6
The end of the answer.`;

const EN_USER_SAMPLE = "What you wrote: a paragraph, with **bold** — and a line\nbreak kept exactly as typed.";

function sessionTextSample(intl: { formatMessage: (d: { id: string }) => string }, id: string, fallback: string): string {
  const text = intl.formatMessage({ id });
  return text !== id ? text : fallback;
}

const FIRST_SIZE: Partial<Record<ZaicodeSessionTextElement, number>> = { h1: 24, h2: 20, h3: 17, h4: 15, h5: 14, h6: 13 };

function styleOf(prefs: ZaicodeSessionTextPrefs, element: ZaicodeSessionTextElement): ZaicodeTextStyle | null {
  if (element === "rule") return null;
  if (element in prefs.headings) return prefs.headings[element as keyof ZaicodeSessionTextPrefs["headings"]];
  return prefs[element as Exclude<ZaicodeSessionTextElement, "rule" | keyof ZaicodeSessionTextPrefs["headings"]>];
}

function withStyle(prefs: ZaicodeSessionTextPrefs, element: ZaicodeSessionTextElement, patch: Partial<ZaicodeTextStyle>): ZaicodeSessionTextPrefs {
  if (element in prefs.headings) {
    const level = element as keyof ZaicodeSessionTextPrefs["headings"];
    return { ...prefs, headings: { ...prefs.headings, [level]: { ...prefs.headings[level], ...patch } } };
  }
  const key = element as Exclude<ZaicodeSessionTextElement, "rule" | keyof ZaicodeSessionTextPrefs["headings"]>;
  return { ...prefs, [key]: { ...prefs[key], ...patch } } as ZaicodeSessionTextPrefs;
}

function PresetButton({ preset, active, onApply, onDelete }: { preset: ZaicodeSessionTextPreset; active: boolean; onApply: () => void; onDelete?: () => void }) {
  const { intl } = useZCodeIntl();
  const presetName = preset.nameId ? intl.formatMessage({ id: preset.nameId }) : preset.name;
  const presetHint = preset.hintId ? intl.formatMessage({ id: preset.hintId }) : preset.hint;
  return (
    <span className="flex items-stretch">
      <button
        type="button"
        className={`border px-1.5 py-px ${active ? "border-[var(--zaicode-highlight,var(--color-warning))] text-foreground" : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground"}`}
        title={presetHint || presetName}
        aria-pressed={active}
        onClick={onApply}
      >
        {presetName}
      </button>
      {onDelete ? (
        <button type="button" className="border border-l-0 border-border px-0.5 text-foreground-subtlest hover:bg-hover" title={intl.formatMessage({ id: "zaicode.sessionText.settings.deletePresetTitle" }, { name: presetName })} onClick={onDelete}>
          <Trash2 className="size-3" />
        </button>
      ) : null}
    </span>
  );
}

export function ZaicodeSessionTextSettings() {
  const { intl } = useZCodeIntl();
  const store = useZaicodeSessionText();
  const prefs = store.editing;
  const [element, setElement] = useState<ZaicodeSessionTextElement>("body");
  const [who, setWho] = useState<"agent" | "user">("agent");
  const importRef = useRef<HTMLInputElement | null>(null);
  const [naming, setNaming] = useState(false);
  const patch = (next: ZaicodeSessionTextPrefs) => store.edit(next);
  const style = styleOf(prefs, element);
  const current = ZAICODE_SESSION_TEXT_ELEMENTS.find((entry) => entry.id === element)!;

  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const errText = (raw: string) => (raw.startsWith("zaicode.sessionText.doc.") ? zaicodeSessionTextErrorText(new Error(raw), fmt) : raw);
  const save = () => {
    const result = store.save();
    if (!result.ok) toast(fmt("zaicode.sessionText.settings.notSavedToast", { error: errText(result.error) }), { variant: "warning" });
    else if (result.unchanged) toast(fmt("zaicode.sessionText.settings.alreadySavedToast"));
    else toast(fmt("zaicode.sessionText.settings.savedToast"));
  };
  // The name is asked for in place (T-128): window.prompt does not exist in the desktop app, so this button used to do nothing.
  const saveAs = (name: string) => {
    store.savePreset(name);
    toast(fmt("zaicode.sessionText.settings.presetSavedToast", { name }));
    setNaming(false);
  };
  const exportFile = () => {
    const blob = new Blob([store.exportDocument()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "zaicode-session-text.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(fmt("zaicode.sessionText.settings.exportToast"));
  };
  const importFile = async (file: File) => {
    const text = await file.text();
    let description: string;
    try {
      // Read and describe first: the operator sees what is about to be
      // replaced, and a bad file stops here with nothing touched.
      description = describeZaicodeSessionTextDocument(parseZaicodeSessionTextDocument(text), fmt);
    } catch (error) {
      toast(zaicodeSessionTextErrorText(error, fmt), { variant: "warning" });
      return;
    }
    const confirmed = await useConfirmDialogStore.getState().requestConfirmation({
      title: fmt("zaicode.sessionText.settings.importConfirmTitle"),
      description: `${description}\n\n${fmt("zaicode.sessionText.settings.importConfirmSuffix")}`,
      confirmLabel: fmt("zaicode.sessionText.settings.importNow"),
    });
    if (!confirmed) {
      toast(fmt("zaicode.sessionText.settings.importCancelledToast"));
      return;
    }
    const result = store.importDocument(text);
    toast(result.ok ? fmt("zaicode.sessionText.doc.importedDesc", { count: result.presetCount ?? 0 }) : fmt("zaicode.sessionText.settings.importFailedToast", { error: errText(result.error) }), result.ok ? { variant: "info" } : { variant: "warning" });
  };

  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs" data-zaicode-session-text-settings data-zaicode-help="sessiontext">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-ui-lg text-foreground">{fmt("zaicode.sessionText.settings.title")}</h2>
          <p className="mt-1 max-w-[720px] text-foreground-subtle">
            {fmt("zaicode.sessionText.settings.intro1")}<b>{fmt("zaicode.sessionText.settings.wordSave")}</b>{fmt("zaicode.sessionText.settings.intro2")}
          </p>
        </div>
        <button
          type="button"
          className="flex shrink-0 items-center gap-1 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
          title={fmt("zaicode.sessionText.settings.defaultTitle")}
          onClick={() => store.reset()}
        >
          <RotateCcw className="size-3" />
          {fmt("zaicode.sessionText.settings.defaultLook")}
        </button>
      </div>

      <div
        className={`flex flex-wrap items-center gap-2 border px-2 py-1 ${store.dirty ? "border-[var(--zaicode-highlight,var(--color-warning))]" : "border-border/60"}`}
        data-zaicode-session-text-savebar
      >
        <span className={store.dirty ? "font-semibold text-foreground" : "text-foreground-subtle"} data-zaicode-dirty={store.dirty ? "true" : "false"}>
          {store.dirty ? fmt("zaicode.sessionText.settings.unsaved") : fmt("zaicode.sessionText.settings.allSaved")}
        </span>
        <button
          type="button"
          className="flex items-center gap-1 border border-border px-1.5 py-px text-foreground hover:bg-hover disabled:opacity-40"
          data-zaicode-session-text-save
          disabled={!store.dirty}
          title={store.dirty ? fmt("zaicode.sessionText.settings.saveTitleDirty") : fmt("zaicode.sessionText.settings.saveTitleClean")}
          onClick={save}
        >
          <Save className="size-3" /> {fmt("zaicode.sessionText.settings.wordSave")}
        </button>
        <button
          type="button"
          className="border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover disabled:opacity-40"
          disabled={!store.dirty}
          title={fmt("zaicode.sessionText.settings.discardTitle")}
          onClick={() => {
            store.discard();
            toast(fmt("zaicode.sessionText.settings.discardedToast"));
          }}
        >
          {fmt("zaicode.sessionText.settings.discard")}
        </button>
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="flex items-center gap-1 border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover"
            title={fmt("zaicode.sessionText.settings.exportTitle")}
            onClick={exportFile}
          >
            <Download className="size-3" /> {fmt("zaicode.sessionText.settings.exportSettings")}
          </button>
          <button
            type="button"
            className="flex items-center gap-1 border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover"
            title={fmt("zaicode.sessionText.settings.importTitle")}
            onClick={() => importRef.current?.click()}
          >
            <Upload className="size-3" /> {fmt("zaicode.sessionText.settings.importSettings")}
          </button>
          <input
            ref={importRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void importFile(file);
              event.target.value = "";
            }}
          />
        </span>
      </div>

      <ZaicodePrefCheck checked={prefs.enabled} onChange={(enabled) => patch({ ...prefs, enabled })} label={fmt("zaicode.sessionText.settings.useThese")} />

      <div className="flex flex-wrap items-center gap-1" data-zaicode-session-text-presets>
        <span className="mr-1 text-foreground-subtle">{fmt("zaicode.sessionText.settings.presetsLabel")}</span>
        {ZAICODE_SESSION_TEXT_BUILT_INS.map((preset) => (
          <PresetButton key={preset.id} preset={preset} active={store.activePresetId === preset.id} onApply={() => store.edit(preset.prefs, preset.id)} />
        ))}
        {store.presets.map((preset) => (
          <PresetButton key={preset.id} preset={preset} active={store.activePresetId === preset.id} onApply={() => store.edit(preset.prefs, preset.id)} onDelete={() => store.deletePreset(preset.id)} />
        ))}
        <span className="ml-1 flex gap-1">
          {naming ? (
            <ZaicodeNameField initial={fmt("zaicode.sessionText.settings.myText")} label={fmt("zaicode.sessionText.settings.presetNameLabel")} confirmLabel={fmt("zaicode.sessionText.settings.savePreset")} className="w-64" onSubmit={saveAs} onCancel={() => setNaming(false)} />
          ) : (
            <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover" title={fmt("zaicode.sessionText.settings.saveAsPresetTitle")} onClick={() => setNaming(true)}>
              <Save className="size-3" /> {fmt("zaicode.sessionText.settings.saveAsPreset")}
            </button>
          )}
        </span>
      </div>

      <div className="flex items-center gap-1" data-zaicode-session-text-who>
        <span className="text-foreground-subtle">{fmt("zaicode.sessionText.settings.whoseText")}</span>
        {(["agent", "user"] as const).map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={who === id}
            className={`border px-1.5 py-px ${who === id ? "border-[var(--zaicode-highlight,var(--color-warning))] text-foreground" : "border-border text-foreground-subtle hover:bg-hover"}`}
            title={id === "agent" ? fmt("zaicode.sessionText.settings.agentTitle") : fmt("zaicode.sessionText.settings.userTitle")}
            onClick={() => setWho(id)}
          >
            {id === "agent" ? fmt("zaicode.sessionText.settings.agentTab") : fmt("zaicode.sessionText.settings.userTab")}
          </button>
        ))}
      </div>

      {who === "user" ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(240px,320px)_minmax(0,1fr)]">
          <div className="flex flex-col gap-2 border border-border/60 p-2">
            <ZaicodeUserTextEditor prefs={prefs} patch={patch} />
          </div>
          <div className="min-w-0 border border-border/60 bg-background p-3" data-zaicode-session-text-preview="user">
            <div className="mb-2 text-foreground-subtlest">{fmt("zaicode.sessionText.settings.userSampleCaption")}</div>
            <div className="flex justify-end">
              <div data-v4-user-input-bubble="true" className="flex max-w-full flex-col gap-2 rounded-xl rounded-tr-xs border border-border bg-surface px-4 py-3 text-ui-base text-foreground">
                <div className="whitespace-pre-wrap break-words">{sessionTextSample(intl, "zaicode.sessionText.settings.userSample", EN_USER_SAMPLE)}</div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className={`grid grid-cols-1 gap-3 lg:grid-cols-[140px_minmax(240px,300px)_minmax(0,1fr)] ${prefs.enabled ? "" : "opacity-60"}`}>
          <div className="flex flex-col gap-px" role="listbox" aria-label={intl.formatMessage({ id: "zaicode.sessionText.element.body" })}>
            {ZAICODE_SESSION_TEXT_ELEMENTS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="option"
                aria-selected={entry.id === element}
                title={intl.formatMessage({ id: entry.hintId })}
                className={`border px-1.5 py-0.5 text-left ${entry.id === element ? "border-[var(--zaicode-highlight,var(--color-warning))] bg-selected text-foreground" : "border-transparent text-foreground-subtle hover:bg-hover"}`}
                onClick={() => setElement(entry.id)}
              >
                {intl.formatMessage({ id: entry.labelId })}
              </button>
            ))}
          </div>
          <div className="flex flex-col gap-2 border border-border/60 p-2">
            <div>
              <div className="text-ui-sm text-foreground">{intl.formatMessage({ id: current.labelId })}</div>
              <div className="text-foreground-subtlest">{intl.formatMessage({ id: current.hintId })}</div>
            </div>
            {style ? (
              <ZaicodeTextStyleEditor style={style} firstSize={FIRST_SIZE[element] ?? 14} onChange={(next) => patch(withStyle(prefs, element, next))}>
                <ZaicodeSessionTextExtras element={element} prefs={prefs} patch={patch} />
              </ZaicodeTextStyleEditor>
            ) : (
              <ZaicodeRuleEditor prefs={prefs} patch={patch} />
            )}
          </div>
          <div className="min-w-0 border border-border/60 bg-background p-3" data-zaicode-session-text-preview>
            <div className="mb-2 text-foreground-subtlest">{fmt("zaicode.sessionText.settings.sampleCaption")}</div>
            <MessageResponse>{sessionTextSample(intl, "zaicode.sessionText.settings.sampleAnswer", EN_SAMPLE)}</MessageResponse>
          </div>
        </div>
      )}
    </section>
  );
}
