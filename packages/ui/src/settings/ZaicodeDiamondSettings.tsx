import { useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  ZAICODE_DIAMOND_DEFAULT_OTHER,
  ZAICODE_DIAMOND_DEFAULT_SAIOPP,
  useZaicodeDiamondPrefs,
  zaicodeDiamondColor,
  type ZaicodeDiamondRule,
} from "@/zaicode/zaicodeDiamondColors.js";
import { ZaicodeRoleGlyph } from "@/zaicode/ZaicodeRoleGlyph.js";
import { ColorField, StudioSection, studioButton } from "./ZaicodeColorParts.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Settings -> ZAICODE -> Colors -> Session diamonds (SRC-049): which colour
 * the ◆ before a session takes for the model its chat works with.
 */

const SAMPLE_MODELS = ["router/SAIFREN", "router/SAIOPP", "anthropic/claude-sonnet-4-6", "openai/gpt-5.5", "zai/GLM-5.3"];

function liveHex(variable: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
  return /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

export function ZaicodeDiamondSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeDiamondPrefs();
  const [match, setMatch] = useState("");
  const [ruleColor, setRuleColor] = useState("#a78bda");
  const addRule = () => {
    const text = match.trim();
    if (!text) return;
    prefs.update({ rules: [...prefs.rules.filter((rule) => rule.match.toLowerCase() !== text.toLowerCase()), { match: text, color: ruleColor }] });
    setMatch("");
  };
  const removeRule = (rule: ZaicodeDiamondRule) => prefs.update({ rules: prefs.rules.filter((entry) => entry !== rule) });
  return (
    <StudioSection
      title={fmt("zaicode.settings.diamond.title")}
      hint={fmt("zaicode.settings.diamond.titleHint")}
      right={
        <button type="button" className={studioButton} onClick={prefs.reset} title={fmt("zaicode.settings.diamond.backToBuiltIn")}>
          {fmt("zaicode.settings.diamond.reset")}
        </button>
      }
    >
      <div className="flex flex-col gap-1.5" data-zaicode-diamond-settings>
        <label className="flex items-center gap-1.5 text-foreground cursor-pointer select-none">
          <Checkbox checked={prefs.byModel} onCheckedChange={(val) => prefs.update({ byModel: Boolean(val) })} />
          {fmt("zaicode.settings.diamond.byModel")}
        </label>
        <div className={cn("grid grid-cols-[120px_auto_auto] items-center gap-x-2 gap-y-1", !prefs.byModel && "opacity-50")}>
          <span className="text-foreground">SAIFREN</span>
          <ColorField value={prefs.saifren || liveHex("--zaicode-highlight", "#f0c040")} title={fmt("zaicode.settings.diamond.saifren")} onChange={(hex) => prefs.update({ saifren: hex })} />
          <button type="button" className={cn(studioButton, !prefs.saifren && "invisible")} title={fmt("zaicode.settings.diamond.backToHighlight")} onClick={() => prefs.update({ saifren: "" })}>
            ✕
          </button>
          <span className="text-foreground">SAIOPP</span>
          <ColorField value={prefs.saiopp || ZAICODE_DIAMOND_DEFAULT_SAIOPP} title={fmt("zaicode.settings.diamond.saiopp")} onChange={(hex) => prefs.update({ saiopp: hex })} />
          <button type="button" className={cn(studioButton, !prefs.saiopp && "invisible")} title={fmt("zaicode.settings.diamond.backToOrange")} onClick={() => prefs.update({ saiopp: "" })}>
            ✕
          </button>
          <span className="text-foreground">{fmt("zaicode.settings.diamond.otherModels")}</span>
          <span className="flex items-center gap-1">
            <select
              className="border border-border bg-background px-1 text-foreground"
              value={prefs.others}
              onChange={(event) => prefs.update({ others: event.target.value === "single" ? "single" : "auto" })}
              aria-label={fmt("zaicode.settings.diamond.otherModels")}
            >
              <option value="auto">{fmt("zaicode.settings.diamond.oneColour")}</option>
              <option value="single">{fmt("zaicode.settings.diamond.allSame")}</option>
            </select>
            {prefs.others === "single" ? (
              <ColorField value={prefs.othersColor || ZAICODE_DIAMOND_DEFAULT_OTHER} title={fmt("zaicode.settings.diamond.otherModels")} onChange={(hex) => prefs.update({ othersColor: hex })} />
            ) : null}
          </span>
          <span />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-foreground-subtle">{fmt("zaicode.settings.diamond.ownRulesHint")}</span>
          {prefs.rules.map((rule) => (
            <div key={rule.match} className="flex items-center gap-1.5">
              <ZaicodeRoleGlyph role="MAIN" color={rule.color} />
              <span className="min-w-[120px] font-mono text-foreground">{rule.match}</span>
              <ColorField value={rule.color} title={rule.match} onChange={(hex) => prefs.update({ rules: prefs.rules.map((entry) => (entry === rule ? { ...entry, color: hex } : entry)) })} />
              <button type="button" className={studioButton} title={fmt("zaicode.settings.diamond.removeRule")} onClick={() => removeRule(rule)}>
                ✕
              </button>
            </div>
          ))}
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              className="w-[140px] border border-border bg-background px-1 font-mono text-foreground"
              placeholder="claude"
              aria-label={fmt("zaicode.settings.diamond.modelIdPart")}
              value={match}
              onChange={(event) => setMatch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") addRule();
              }}
            />
            <ColorField value={ruleColor} title={fmt("zaicode.settings.diamond.ruleColour")} onChange={setRuleColor} />
            <button type="button" className={studioButton} disabled={!match.trim()} onClick={addRule}>
              {fmt("zaicode.settings.diamond.add")}
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-border pt-1.5" aria-label={fmt("zaicode.settings.lights.previewTitle")}>
          {SAMPLE_MODELS.map((model) => (
            <span key={model} className="flex items-center gap-1 text-foreground-subtle">
              <ZaicodeRoleGlyph role="MAIN" {...(zaicodeDiamondColor(model, prefs) ? { color: zaicodeDiamondColor(model, prefs)! } : {})} />
              {model.slice(model.indexOf("/") + 1)}
            </span>
          ))}
        </div>
      </div>
    </StudioSection>
  );
}
