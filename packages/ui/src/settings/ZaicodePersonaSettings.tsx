import { useRef, useState } from "react";
import {
  DED_ESOTERIC_WISDOM_PRESET_ID,
  ZAICODE_BUILTIN_PERSONA_PRESETS,
  exportZaicodePersonaDocument,
  findBuiltinZaicodePersonaPreset,
  parseZaicodePersonaDocument,
  resolveZaicodePersonaOutputStyle,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  patchZaicodePersona,
  resetZaicodePersonaDefaults,
  setZaicodePersona,
  setZaicodePersonaSessionOverride,
  useZaicodePersona,
} from "@/zaicode/zaicodePersona.js";
import { useZaicodeSessionNav } from "@/zaicode/zaicodeSessionNav.js";

/**
 * Settings -> ZAICODE -> Conversational Personality (§13):
 * Optional, editable personality preset (disabled by default for ordinary customer profiles).
 * Shapes conversational replies only without replacing engineering instructions, tool contracts,
 * SAIPEN protocol rules, or machine-readable formats.
 */
export function ZaicodePersonaSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string>) => intl.formatMessage({ id: `zaicode.settings.persona.${id}` }, values);
  const settings = useZaicodePersona();
  const activeSessionId = useZaicodeSessionNav((state) => state.activeTaskId);
  const [showPreview, setShowPreview] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement | null>(null);

  const resolved = resolveZaicodePersonaOutputStyle(settings, activeSessionId);
  const hasSessionOverride = Boolean(
    activeSessionId && Object.hasOwn(settings.sessionOverrides, activeSessionId),
  );
  const sessionOverrideEnabled =
    activeSessionId && hasSessionOverride ? settings.sessionOverrides[activeSessionId]!.enabled : null;

  const handlePresetChange = (presetId: string) => {
    const builtin = findBuiltinZaicodePersonaPreset(presetId);
    patchZaicodePersona({
      presetId,
      ...(builtin ? { customPrompt: builtin.prompt } : {}),
    });
    setStatusMessage(fmt("status.presetSelected", { name: builtin?.name ?? fmt("custom") }));
  };

  const handleExport = () => {
    const blob = new Blob([exportZaicodePersonaDocument(settings)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "zaicode-persona.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatusMessage(fmt("status.exported"));
  };

  const handleImport = async (file: File) => {
    try {
      const next = parseZaicodePersonaDocument(await file.text());
      setZaicodePersona(next);
      setStatusMessage(fmt("status.imported"));
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs" data-zaicode-persona-settings>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-ui-lg text-foreground">{fmt("title")}</h2>
          <p className="mt-0.5 text-foreground-subtle">
            {fmt("description")}
          </p>
        </div>
        <label className="flex items-center gap-2 text-ui-xs text-foreground">
          <Switch
            checked={settings.enabled}
            onCheckedChange={(enabled) => {
              patchZaicodePersona({ enabled });
              setStatusMessage(fmt(enabled ? "status.enabled" : "status.disabled"));
            }}
            aria-label={fmt("enableAria")}
          />
          {fmt(settings.enabled ? "enabled" : "disabledDefault")}
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <label className="flex items-center gap-2">
          <span className="text-foreground-subtle">{fmt("preset")}</span>
          <select
            className="border border-border bg-background px-2 py-1 text-foreground"
            value={settings.presetId}
            onChange={(event) => handlePresetChange(event.target.value)}
            data-zaicode-persona-preset-select
          >
            {ZAICODE_BUILTIN_PERSONA_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.name}
              </option>
            ))}
            <option value="custom">{fmt("custom")}</option>
          </select>
        </label>
        <span className="ml-auto flex flex-wrap gap-1.5">
          <Button size="sm" variant="outline" onClick={() => setShowPreview((prev) => !prev)}>
            {fmt(showPreview ? "hidePreview" : "preview")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              resetZaicodePersonaDefaults();
              setStatusMessage(fmt("status.restored"));
            }}
          >
            {fmt("restoreDefaults")}
          </Button>
          <Button size="sm" variant="outline" onClick={handleExport}>
            {fmt("export")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => importRef.current?.click()}>
            {fmt("import")}
          </Button>
          <input
            ref={importRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handleImport(file);
              event.target.value = "";
            }}
          />
        </span>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-foreground-subtle">{fmt("prompt")}</span>
        <textarea
          className="min-h-40 w-full resize-y border border-border bg-background p-2 text-ui-base leading-relaxed text-foreground"
          value={settings.customPrompt}
          onChange={(event) => patchZaicodePersona({ customPrompt: event.target.value })}
          data-zaicode-persona-prompt-editor
        />
      </label>

      {activeSessionId ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
          <span className="text-foreground-subtle">{fmt("sessionOverride")}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setZaicodePersonaSessionOverride(activeSessionId, {
                enabled: true,
                presetId: settings.presetId || DED_ESOTERIC_WISDOM_PRESET_ID,
              });
              setStatusMessage(fmt("status.sessionOn"));
            }}
          >
            {fmt("forceOn")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setZaicodePersonaSessionOverride(activeSessionId, { enabled: false });
              setStatusMessage(fmt("status.sessionOff"));
            }}
          >
            {fmt("forceOff")}
          </Button>
          {hasSessionOverride ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setZaicodePersonaSessionOverride(activeSessionId, null);
                setStatusMessage(fmt("status.sessionCleared"));
              }}
            >
              {fmt(sessionOverrideEnabled ? "clearOverrideOn" : "clearOverrideOff")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {showPreview ? (
        <div className="border border-border/60 bg-background p-2" data-zaicode-persona-preview>
          <div className="mb-1 font-medium text-foreground">
            {resolved ? fmt("previewTitleActive", { name: resolved.name }) : fmt("previewTitleInactive")}
          </div>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-ui-base leading-relaxed text-foreground-subtle">
            {resolved ? resolved.prompt : fmt("disabledPreview")}
          </pre>
        </div>
      ) : null}

      {statusMessage ? (
        <p className="text-foreground-subtle" role="status">
          {statusMessage}
        </p>
      ) : null}
    </section>
  );
}
