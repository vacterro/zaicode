import { useState } from "react";
import { Play, RotateCcw, Wand2 } from "lucide-react";
import { toast } from "@/components/ui/toast.js";
import { ZaicodePrefSegment, ZaicodePrefStepper } from "@/zaicode/ZaicodePrefControls.js";
import {
  readZaicodeSoundSettings,
  setZaicodeSoundSettings,
  zaicodeEffectiveGainDb,
  zaicodeSoundEventDef,
} from "@/zaicode/zaicodeSoundSettingsModel.js";
import { playZaicodeSoundFile, resolveSoundUrl } from "@/zaicode/zaicodeSoundEvents.js";
import {
  ZAICODE_NORMALIZE_ATTENUATION_CAP_DEFAULT,
  ZAICODE_NORMALIZE_ATTENUATION_CAP_MAX,
  ZAICODE_NORMALIZE_ATTENUATION_CAP_MIN,
  ZAICODE_NORMALIZE_PROFILES,
  ZAICODE_NORMALIZE_PROFILE_IDS,
  normalizeZaicodeAttenuationCap,
  planZaicodeNormalization,
  type ZaicodeNormalizePlan,
  type ZaicodeNormalizeProfileId,
} from "@/zaicode/zaicodeSoundAnalysis.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  applyZaicodeNormalization,
  collectZaicodeNormalizeTargets,
  readZaicodeAnalysisCache,
  runZaicodeNormalizePass,
  undoZaicodeNormalization,
  writeZaicodeAnalysisCache,
} from "@/zaicode/zaicodeSoundNormalize.js";

/**
 * Settings -> Sounds -> "Normalize configured sounds" (Wave 3, part A).
 *
 * One button, and it never lies: the table it shows IS the plan that Apply
 * writes, computed from measurements the operator can see. Nothing is applied
 * until they press Apply, and Undo takes the compensation away again without
 * touching a single sound they chose.
 *
 * The pass yields between files and reports a file it could not read, because
 * a 200-row table with one broken file is a normal afternoon, not a failure.
 */

const REASON_TEXT_ID: Record<string, string> = {
  "capped-attenuation": "zaicode.settings.normalize.reasonCappedAttenuation",
  "capped-boost": "zaicode.settings.normalize.reasonCappedBoost",
  "peak-limited": "zaicode.settings.normalize.reasonPeakLimited",
  unmeasured: "zaicode.settings.normalize.reasonUnmeasured",
  ok: "",
};

export function ZaicodeSoundNormalizePanel() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const PROFILE_OPTIONS = ZAICODE_NORMALIZE_PROFILE_IDS.map((id) => ({
    value: id,
    label: fmt(ZAICODE_NORMALIZE_PROFILES[id].labelId),
  }));
  const [profile, setProfile] = useState<ZaicodeNormalizeProfileId>("standard");
  const [cap, setCap] = useState(ZAICODE_NORMALIZE_ATTENUATION_CAP_DEFAULT);
  const [plan, setPlan] = useState<ZaicodeNormalizePlan | null>(null);
  const [busy, setBusy] = useState(false);
  const settings = readZaicodeSoundSettings();
  const normalizedCount = Object.values(settings.events).filter((row) => zaicodeEffectiveGainDb(row) !== row.gainDb).length;

  const run = async () => {
    setBusy(true);
    try {
      const cache = readZaicodeAnalysisCache();
      const targets = collectZaicodeNormalizeTargets(settings);
      if (targets.length === 0) {
        toast(fmt("zaicode.settings.normalize.noSoundsYet"));
        return;
      }
      const context = new AudioContext();
      const result = await runZaicodeNormalizePass(targets, {
        cache,
        decode: async (sound) => {
          const url = await resolveSoundUrl(sound);
          if (!url) return null;
          const response = await fetch(url);
          if (!response.ok) return null;
          const buffer = await context.decodeAudioData(await response.arrayBuffer());
          return { samples: buffer.getChannelData(0), sampleRate: buffer.sampleRate };
        },
        fetchBytes: async (sound) => {
          const url = await resolveSoundUrl(sound);
          if (!url) return null;
          const response = await fetch(url);
          return response.ok ? await response.arrayBuffer() : null;
        },
        onProgress: (done, total) => {
          if (done === total) return;
          toast(fmt("zaicode.settings.normalize.measuringProgress", { done, total }), { durationMs: 400, dedupeKey: "zaicode-normalize-progress" });
        },
      });
      writeZaicodeAnalysisCache(cache, Date.now());
      await context.close();
      const next = planZaicodeNormalization(result.inputs, { profile, attenuationCapDb: cap });
      setPlan(next);
      if (result.failed.length > 0) {
        toast(fmt("zaicode.settings.normalize.measuredSummary", { inputs: result.inputs.length, failed: result.failed.length }), { variant: "warning" });
      }
      if (next.rows.length === 0) toast(fmt("zaicode.settings.normalize.nothingToNormalize"));
    } finally {
      setBusy(false);
    }
  };

  const apply = () => {
    if (!plan) return;
    setZaicodeSoundSettings(applyZaicodeNormalization(plan, readZaicodeSoundSettings()));
    toast(fmt("zaicode.settings.normalize.normalizedToast", { changed: plan.changed }));
    setPlan(null);
  };

  const undo = () => {
    setZaicodeSoundSettings(undoZaicodeNormalization(readZaicodeSoundSettings()));
    toast(fmt("zaicode.settings.normalize.undoneToast"));
  };

  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-3 text-ui-xs" data-zaicode-sound-normalize data-zaicode-help="sounds">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1 text-ui-sm text-foreground">
          <Wand2 className="size-3" />
          {fmt("zaicode.settings.normalize.loudness")}
        </span>
        <button
          type="button"
          className="flex items-center gap-1 border border-border px-1.5 py-px text-foreground hover:bg-hover disabled:opacity-40"
          data-zaicode-normalize-run
          disabled={busy}
          title={fmt("zaicode.settings.normalize.runTitle")}
          onClick={() => void run()}
        >
          {busy ? fmt("zaicode.settings.normalize.measuring") : fmt("zaicode.settings.normalize.runButton")}
        </button>
        <button
          type="button"
          className="flex items-center gap-1 border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover disabled:opacity-40"
          data-zaicode-normalize-undo
          disabled={normalizedCount === 0}
          title={fmt("zaicode.settings.normalize.undoTitle")}
          onClick={undo}
        >
          <RotateCcw className="size-3" />
          {normalizedCount > 0 ? fmt("zaicode.settings.normalize.undoCount", { count: normalizedCount }) : fmt("zaicode.settings.normalize.undoButton")}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <ZaicodePrefSegment
          label={fmt("zaicode.settings.normalize.strengthLabel")}
          value={profile}
          options={PROFILE_OPTIONS}
          onChange={(value) => setProfile(value)}
        />
        <span className="text-foreground-subtlest">{fmt(ZAICODE_NORMALIZE_PROFILES[profile].hintId)}</span>
        <ZaicodePrefStepper
          label={fmt("zaicode.settings.normalize.capLabel")}
          value={cap}
          min={ZAICODE_NORMALIZE_ATTENUATION_CAP_MIN}
          max={ZAICODE_NORMALIZE_ATTENUATION_CAP_MAX}
          step={1}
          format={(db) => `${db} dB`}
          onChange={(value) => setCap(normalizeZaicodeAttenuationCap(value))}
        />
        <span className="max-w-[46ch] text-foreground-subtlest">
          {fmt("zaicode.settings.normalize.capNote", { percent: `${Math.round(ZAICODE_NORMALIZE_PROFILES[profile].strength * 100)}%` })}
        </span>
      </div>

      {plan ? (
        <div className="flex flex-col gap-1 border border-border/60 p-2" data-zaicode-normalize-plan>
          <div className="flex flex-wrap items-center gap-2 text-foreground-subtle">
            <span>
              {fmt("zaicode.settings.normalize.referenceLine", { count: plan.rows.filter((row) => row.measured).length })}{" "}
              <b className="text-foreground">{plan.referenceDb === -Infinity ? "—" : `${plan.referenceDb.toFixed(1)} dB`}</b>
            </span>
            <span>
              {fmt("zaicode.settings.normalize.changeLine")} <b className="text-foreground">{fmt("zaicode.settings.normalize.eventsWord", { count: plan.changed })}</b>
            </span>
            <span>
              {fmt("zaicode.settings.normalize.boostCeilingLine")} <b className="text-foreground">+{plan.profile.boostCapDb} dB</b>
            </span>
            <button
              type="button"
              className="ml-auto flex items-center gap-1 border border-border px-1.5 py-px text-foreground hover:bg-hover"
              data-zaicode-normalize-apply
              onClick={apply}
            >
              <Play className="size-3" />
              {fmt("zaicode.settings.normalize.apply")}
            </button>
          </div>
          <div className="max-h-64 overflow-auto">
            <table className="w-full text-left">
              <thead className="text-foreground-subtlest">
                <tr>
                  <th className="py-0.5 pr-2 font-normal">{fmt("zaicode.settings.normalize.colEvent")}</th>
                  <th className="py-0.5 pr-2 font-normal">{fmt("zaicode.settings.normalize.colBefore")}</th>
                  <th className="py-0.5 pr-2 font-normal">{fmt("zaicode.settings.normalize.colChange")}</th>
                  <th className="py-0.5 pr-2 font-normal">{fmt("zaicode.settings.normalize.colAfter")}</th>
                  <th className="py-0.5 font-normal">{fmt("zaicode.settings.normalize.colNote")}</th>
                </tr>
              </thead>
              <tbody>
                {plan.rows.map((row) => (
                  <tr key={row.id} className="border-t border-border/40">
                    <td className="py-0.5 pr-2">{zaicodeSoundEventDef(row.id) ? fmt(zaicodeSoundEventDef(row.id)!.labelId) : row.id}</td>
                    <td className="py-0.5 pr-2 tabular-nums">{row.measured ? `${row.beforeDb.toFixed(1)} dB` : "—"}</td>
                    <td className="py-0.5 pr-2 tabular-nums">
                      <span className="inline-flex items-center gap-1">
                        {row.gainDb > 0 ? `+${row.gainDb}` : row.gainDb} dB
                        <button
                          type="button"
                          className="flex size-4 items-center justify-center border border-border text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-40"
                          data-zaicode-normalize-preview={row.id}
                          disabled={!row.measured}
                          title={fmt("zaicode.settings.normalize.hearTitle", { db: row.afterDb.toFixed(1) })}
                          onClick={() => {
                            const event = settings.events[row.id];
                            if (!event) return;
                            void playZaicodeSoundFile(event.sound, {
                              gainDb: zaicodeEffectiveGainDb(event) + row.gainDb,
                              preview: true,
                              ownMix: true,
                            });
                          }}
                        >
                          <Play className="size-2.5" />
                        </button>
                      </span>
                    </td>
                    <td className="py-0.5 pr-2 tabular-nums">{row.measured ? `${row.afterDb.toFixed(1)} dB` : "—"}</td>
                    <td className="py-0.5 text-foreground-subtlest">{REASON_TEXT_ID[row.reason] ? fmt(REASON_TEXT_ID[row.reason]!) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-foreground-subtlest">{fmt("zaicode.settings.normalize.nothingStoredNote")}</p>
        </div>
      ) : null}
    </section>
  );
}

