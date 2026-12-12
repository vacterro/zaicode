import { useState } from "react";
import { Check, Copy, Dice5, Lock, Play } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import {
  SPG_LEVELS_PER_STAGE,
  SPG_STAGES,
  saipeggleCampaign,
  saipeggleLayout,
  saipeggleLevelCode,
  saipeggleParseLevelCode,
  saipeggleRandomSpec,
  type SpgLevelSpec,
} from "./saipeggleLevels.js";
import { SPG_POWER_INFO, SPG_POWERS } from "./saipeggleModel.js";
import { saipeggleNewSeed } from "./saipeggleRandom.js";
import { useSaipeggle } from "./saipeggleStore.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** SAIPEGGLE's Levels and How-to-play screens. */

const CAMPAIGN = saipeggleCampaign();
const fmtNum = (value: number) => value.toLocaleString("en-US");

export function ZaicodeSaipeggleLevels({
  current,
  onPlay,
}: {
  current: SpgLevelSpec;
  onPlay: (choice: { index: number } | { spec: SpgLevelSpec }) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const levelNameOf = (sp: SpgLevelSpec) => {
    const base = sp.name.startsWith("zaicode.saipeggle.") ? fmt(sp.name) : sp.name;
    return `${base}${sp.nameSuffixId ? fmt(sp.nameSuffixId) : ""}${sp.nameSuffixText ?? ""}`;
  };
  const progress = useSaipeggle((state) => state.progress);
  const settings = useSaipeggle((state) => state.settings);
  const setSettings = useSaipeggle((state) => state.setSettings);
  const [seed, setSeed] = useState(settings.seed || saipeggleNewSeed());
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const copyCode = () => {
    const text = saipeggleLevelCode(current, current.places ?? saipeggleLayout(current, settings.density));
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-ui-xs" data-zaicode-saipeggle-levels>
      <section className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-ui-sm text-foreground">{fmt("zaicode.saipeggle.panels.adventure")}</h3>
          <span className="text-foreground-subtle">
            {fmt("zaicode.saipeggle.panels.clearedSummary", { cleared: Object.keys(progress.cleared).filter((id) => /^\d+-\d+$/.test(id)).length, total: CAMPAIGN.length, score: fmtNum(progress.totalScore) })}
          </span>
        </div>
        <div className="grid gap-1" style={{ gridTemplateColumns: "minmax(120px, 180px) repeat(5, minmax(0, 1fr))" }}>
          {SPG_STAGES.map((stage) => (
            <div key={stage.index} className="contents">
              <div className="flex flex-col justify-center border border-border/60 px-1.5 py-0.5">
                <span className="text-foreground">
                  {stage.index}. {fmt(stage.nameId)}
                </span>
                <span className="text-foreground-subtle">
                  {fmt(SPG_POWER_INFO[stage.power].masterId)} · {fmt(SPG_POWER_INFO[stage.power].nameId)}
                </span>
              </div>
              {Array.from({ length: SPG_LEVELS_PER_STAGE }, (_, i) => {
                const index = (stage.index - 1) * SPG_LEVELS_PER_STAGE + i;
                const spec = CAMPAIGN[index]!;
                const locked = index >= progress.unlocked;
                const cleared = progress.cleared[spec.id] === true;
                return (
                  <button
                    key={spec.id}
                    type="button"
                    disabled={locked}
                    title={locked ? fmt("zaicode.saipeggle.panels.lockedTitle") : `${levelNameOf(spec)}${progress.best[spec.id] ? fmt("zaicode.saipeggle.panels.bestSuffix", { score: fmtNum(progress.best[spec.id]!) }) : ""}`}
                    className={cn(
                      "flex min-w-0 flex-col items-start border px-1.5 py-0.5 text-left",
                      spec.id === current.id ? "border-[var(--zaicode-highlight,var(--color-warning))] bg-selected" : "border-border hover:bg-hover",
                      locked && "opacity-40",
                    )}
                    onClick={() => onPlay({ index })}
                  >
                    <span className="flex w-full items-center gap-1 text-foreground">
                      {spec.id}
                      {locked ? <Lock className="size-3" /> : cleared ? <Check className="size-3 text-[var(--color-success)]" /> : null}
                    </span>
                    <span className="w-full truncate text-foreground-subtle">{levelNameOf(spec)}</span>
                    <span className="tabular-nums text-foreground-subtlest">{progress.best[spec.id] ? fmtNum(progress.best[spec.id]!) : "—"}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-1 border border-border/60 p-2">
        <h3 className="text-ui-sm text-foreground">{fmt("zaicode.saipeggle.panels.quickPlayTitle")}</h3>
        <p className="text-foreground-subtle">{fmt("zaicode.saipeggle.panels.quickPlayHint")}</p>
        <div className="flex flex-wrap items-center gap-1">
          <input
            className="w-40 border border-border bg-background px-1.5 py-0.5 text-foreground"
            value={seed}
            maxLength={32}
            aria-label={fmt("zaicode.saipeggle.panels.levelCode")}
            onChange={(event) => setSeed(event.target.value.toUpperCase())}
          />
          <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-0.5 hover:bg-hover" onClick={() => setSeed(saipeggleNewSeed())}>
            <Dice5 className="size-3" /> {fmt("zaicode.saipeggle.panels.newSeed")}
          </button>
          <button
            type="button"
            className="flex items-center gap-1 border border-[var(--zaicode-highlight,var(--color-warning))] px-1.5 py-0.5 text-foreground hover:bg-hover"
            onClick={() => {
              const clean = seed.trim() || saipeggleNewSeed();
              setSettings({ seed: clean });
              onPlay({ spec: saipeggleRandomSpec(clean) });
            }}
          >
            <Play className="size-3" /> {fmt("zaicode.saipeggle.panels.playSeed")}
          </button>
        </div>
      </section>

      <section className="flex flex-col gap-1 border border-border/60 p-2">
        <h3 className="text-ui-sm text-foreground">{fmt("zaicode.saipeggle.panels.shareTitle")}</h3>
        <div className="flex flex-wrap items-center gap-1">
          <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-0.5 hover:bg-hover" onClick={copyCode}>
            <Copy className="size-3" /> {copied ? fmt("zaicode.saipeggle.panels.copied") : fmt("zaicode.saipeggle.panels.copyCodeOf", { name: levelNameOf(current) })}
          </button>
        </div>
        <textarea
          className="h-14 w-full resize-none border border-border bg-background px-1.5 py-0.5 font-mono text-foreground"
          placeholder={fmt("zaicode.saipeggle.panels.codePlaceholder")}
          value={code}
          aria-label={fmt("zaicode.saipeggle.panels.levelCode")}
          onChange={(event) => {
            setCode(event.target.value);
            setCodeError(null);
          }}
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="flex items-center gap-1 border border-border px-1.5 py-0.5 hover:bg-hover disabled:opacity-40"
            disabled={!code.trim()}
            onClick={() => {
              const spec = saipeggleParseLevelCode(code);
              if (spec) onPlay({ spec });
              else setCodeError(fmt("zaicode.saipeggle.panels.notLevelCode"));
            }}
          >
            <Play className="size-3" /> {fmt("zaicode.saipeggle.panels.playPasted")}
          </button>
          {codeError ? <span className="text-[var(--color-destructive)]">{codeError}</span> : null}
        </div>
      </section>
    </div>
  );
}

export function ZaicodeSaipeggleHelp() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-ui-xs text-foreground-subtle" data-zaicode-saipeggle-help>
      <h3 className="text-ui-sm text-foreground">{fmt("zaicode.saipeggle.panels.howToPlay")}</h3>
      <p>{fmt("zaicode.saipeggle.panels.helpIntro")}</p>
      <ul className="list-disc pl-4">
        <li>{fmt("zaicode.saipeggle.panels.helpScores")}</li>
        <li>{fmt("zaicode.saipeggle.panels.helpMultiplier")}</li>
        <li>{fmt("zaicode.saipeggle.panels.helpBucket")}</li>
        <li>{fmt("zaicode.saipeggle.panels.helpLongShot")}</li>
        <li>{fmt("zaicode.saipeggle.panels.helpFever")}</li>
        <li>{fmt("zaicode.saipeggle.panels.helpPurple")}</li>
      </ul>
      <h3 className="text-ui-sm text-foreground">{fmt("zaicode.saipeggle.panels.mastersPowers")}</h3>
      <ul className="list-disc pl-4">
        {SPG_POWERS.map((power) => (
          <li key={power}>
            {fmt("zaicode.saipeggle.panels.powerLine", { master: fmt(SPG_POWER_INFO[power].masterId), name: fmt(SPG_POWER_INFO[power].nameId), text: fmt(SPG_POWER_INFO[power].textId) })}
          </li>
        ))}
      </ul>
      <h3 className="text-ui-sm text-foreground">{fmt("zaicode.saipeggle.panels.keys")}</h3>
      <p>{fmt("zaicode.saipeggle.panels.helpKeys")}</p>
    </div>
  );
}
