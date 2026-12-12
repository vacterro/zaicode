import { ZaicodePrefCheck, ZaicodePrefHeading } from "./ZaicodePrefControls.js";
import { ZAICODE_COMPOSER_PARTS, useZaicodeComposerPrefs } from "./zaicodeComposerPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Every part of the message box's SAIPEN strip, on / off (SRC-038). The same
 * panel sits in Settings -> Layout & home and on a right-click of the strip's
 * compact button.
 */
export function ZaicodeComposerPartsPanel() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeComposerPrefs();
  const full = ZAICODE_COMPOSER_PARTS.filter((part) => !part.compact && !part.menu);
  const compact = ZAICODE_COMPOSER_PARTS.filter((part) => part.compact);
  const menu = ZAICODE_COMPOSER_PARTS.filter((part) => part.menu);
  return (
    <div className="flex flex-col gap-1.5 text-ui-xs" data-zaicode-composer-parts>
      <ZaicodePrefCheck
        checked={prefs.compact}
        onChange={(on) => prefs.update({ compact: on })}
        label={fmt("zaicode.composerParts.compactLabel")}
        hint={fmt("zaicode.composerParts.compactHint")}
      />
      <ZaicodePrefHeading>{fmt("zaicode.composerParts.fullHeading")}</ZaicodePrefHeading>
      {full.map((part) => (
        <ZaicodePrefCheck
          key={part.key}
          checked={prefs[part.key]}
          onChange={(on) => prefs.update({ [part.key]: on })}
          label={fmt(part.labelId)}
          hint={fmt(part.hintId)}
        />
      ))}
      <ZaicodePrefHeading>{fmt("zaicode.composerParts.compactHeading")}</ZaicodePrefHeading>
      {compact.map((part) => (
        <ZaicodePrefCheck
          key={part.key}
          checked={prefs[part.key]}
          onChange={(on) => prefs.update({ [part.key]: on })}
          label={fmt(part.labelId)}
          hint={fmt(part.hintId)}
        />
      ))}
      <ZaicodePrefHeading>{fmt("zaicode.composerParts.menuHeading")}</ZaicodePrefHeading>
      {menu.map((part) => (
        <ZaicodePrefCheck
          key={part.key}
          checked={prefs[part.key]}
          onChange={(on) => prefs.update({ [part.key]: on })}
          label={fmt(part.labelId)}
          hint={fmt(part.hintId)}
        />
      ))}
      <button
        type="button"
        className="self-start border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
        onClick={prefs.reset}
      >
        {fmt("zaicode.composerParts.defaultsWord")}
      </button>
    </div>
  );
}
