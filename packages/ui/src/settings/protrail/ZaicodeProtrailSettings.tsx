import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { PROTRAIL_COLOR_PRESETS, protrailRgbToHex } from "@/zaicode/protrail/protrailModel.js";
import { useZaicodeProtrail } from "@/zaicode/protrail/zaicodeProtrailStore.js";
import { useZaicodeProtrailGlobalStatus, zaicodeProtrailGlobalSupported } from "@/zaicode/protrail/zaicodeProtrailGlobal.js";
import { zaicodeProtrailStatusLine } from "@/zaicode/protrail/protrailGlobalConverge.js";
import { ZaicodeProtrailClickTab } from "./ZaicodeProtrailClickTab.js";
import { ProtrailCheck, ProtrailGrid, ProtrailGroup } from "./ZaicodeProtrailControls.js";
import { ZaicodeProtrailTrailTab } from "./ZaicodeProtrailTrailTab.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Settings -> ProTrail (SRC-062): ProTrail (vacterro/protrail) inside
 * ZAICODE, with ProTrail's own three tabs. General holds the master switch,
 * where it draws (the whole desktop or only this window), the six colour
 * presets and the ZAICODE extras (pixel look, calm interface).
 */

type Tab = "general" | "trail" | "click";

function GeneralTab() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const { config, set, setTrail, setClick, resetAll } = useZaicodeProtrail();
  const status = useZaicodeProtrailGlobalStatus();
  const desktop = zaicodeProtrailGlobalSupported();
  const off = !config.enabled;
  return (
    <div className="flex flex-col gap-2">
      <ProtrailGroup
        title={fmt("zaicode.settings.protrail.title")}
        right={
          <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover" onClick={resetAll}>
            <RotateCcw className="size-3" /> {fmt("zaicode.settings.protrail.restoreAll")}
          </button>
        }
      >
        <ProtrailCheck label={fmt("zaicode.settings.protrail.onHint")} checked={config.enabled} onChange={(enabled) => set({ enabled })} />
        <div className="flex flex-wrap gap-3">
          <ProtrailCheck label={fmt("zaicode.settings.protrail.trailCheck")} checked={config.trail.enabled} disabled={off} onChange={(enabled) => setTrail({ enabled })} />
          <ProtrailCheck label={fmt("zaicode.settings.protrail.clickEffects")} checked={config.click.enabled} disabled={off} onChange={(enabled) => setClick({ enabled })} />
        </div>
      </ProtrailGroup>
      <ProtrailGroup title={fmt("zaicode.settings.protrail.whereDraws")}>
        <ProtrailGrid
          value={config.everywhere ? "everywhere" : "window"}
          columns={2}
          disabled={off}
          options={[
            { value: "everywhere", label: fmt("zaicode.settings.protrail.everywhereWin"), hint: fmt("zaicode.settings.protrail.everywhereHint") },
            { value: "window", label: fmt("zaicode.settings.protrail.onlyZaicode"), hint: fmt("zaicode.settings.protrail.onlyZaicodeHint") },
          ]}
          onChange={(value) => set({ everywhere: value === "everywhere" })}
        />
        {config.everywhere ? (
          <span className="text-foreground-subtle" data-zaicode-protrail-status={status.state}>
            {desktop ? zaicodeProtrailStatusLine(status) : fmt("zaicode.settings.protrail.noDesktop")}
          </span>
        ) : null}
        <span className="text-foreground-subtle">{fmt("zaicode.settings.protrail.clickThroughNote")}</span>
      </ProtrailGroup>
      <ProtrailGroup title={fmt("zaicode.settings.protrail.colourPresets")}>
        <div className="grid grid-cols-3 gap-px md:grid-cols-6">
          {PROTRAIL_COLOR_PRESETS.map((preset) => (
            <button
              key={preset.name}
              type="button"
              disabled={off}
              title={fmt("zaicode.settings.protrail.presetModeLine", { mode: preset.mode === "full" ? fmt("zaicode.settings.protrail.modeSolid") : fmt("zaicode.settings.protrail.modeGradient") })}
              className="flex items-center gap-1.5 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-50"
              onClick={() => {
                setTrail({ colorMode: preset.mode, start: preset.start, fade: preset.fade });
                setClick({ color: preset.click });
              }}
            >
              <span
                className="size-3 shrink-0 border border-border"
                style={{ background: `linear-gradient(90deg, ${protrailRgbToHex(preset.start)}, ${protrailRgbToHex(preset.fade)})` }}
              />
              {preset.name}
            </button>
          ))}
        </div>
      </ProtrailGroup>
      <ProtrailGroup title={fmt("zaicode.settings.protrail.lookGroup")}>
        <ProtrailGrid
          label={fmt("zaicode.settings.protrail.pixelSizeHint")}
          value={String(config.pixelSize)}
          columns={4}
          disabled={off}
          options={["1", "2", "3", "4"].map((value) => ({ value, label: value === "1" ? fmt("zaicode.settings.protrail.smoothOption") : `${value} px` }))}
          onChange={(value) => set({ pixelSize: Number(value) })}
        />
        <ProtrailCheck
          label={fmt("zaicode.settings.protrail.pauseCalm")}
          checked={config.followCalm}
          disabled={off}
          onChange={(followCalm) => set({ followCalm })}
        />
      </ProtrailGroup>
    </div>
  );
}

export function ZaicodeProtrailSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const [tab, setTab] = useState<Tab>("general");
  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs" data-zaicode-protrail-settings data-zaicode-help="protrail">
      <div>
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.protrail.title")}</h2>
        <p className="mt-1 max-w-[620px] text-foreground-subtle">{fmt("zaicode.settings.protrail.intro")}</p>
      </div>
      <ProtrailGrid value={tab} columns={3} options={[
        { value: "general", label: fmt("zaicode.settings.protrail.tabGeneral") },
        { value: "trail", label: fmt("zaicode.settings.protrail.tabTrail") },
        { value: "click", label: fmt("zaicode.settings.protrail.tabClick") },
      ]} onChange={setTab} />
      {tab === "general" ? <GeneralTab /> : tab === "trail" ? <ZaicodeProtrailTrailTab /> : <ZaicodeProtrailClickTab />}
    </section>
  );
}
