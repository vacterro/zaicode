import {
  ZAICODE_QUALITY_BUDGET_PRESETS_HOURS,
  ZAICODE_QUALITY_LEVELS,
  type ZaicodeQualityLevel,
} from "@zcode/shared";
import { ZaicodePrefCheck, ZaicodePrefSegment, ZaicodePrefStepper } from "@/zaicode/ZaicodePrefControls.js";
import { ZAICODE_AUTO_RETRY_HARD_CAP, useZaicodeUiPrefs } from "@/zaicode/zaicodeUiPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const QUALITY_LEVEL_LABEL_IDS: Record<ZaicodeQualityLevel, string> = {
  FAST: "zaicode.settings.retry.qualityFast",
  BALANCED: "zaicode.settings.retry.qualityBalanced",
  QUALITY_FIRST: "zaicode.settings.retry.qualityFirst",
  QUALITY_MAX: "zaicode.settings.retry.qualityMax",
};

/** SRC-051: what ZAICODE does when a turn fails (limit, network, provider). */
export function ZaicodeRetrySettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const QUALITY_LEVEL_OPTIONS = ZAICODE_QUALITY_LEVELS.map((level) => ({
    value: level,
    label: fmt(QUALITY_LEVEL_LABEL_IDS[level]),
  }));
  const autoRetry = useZaicodeUiPrefs((state) => state.autoRetry);
  const intervalSec = useZaicodeUiPrefs((state) => state.autoRetryIntervalSec);
  const maxAttempts = useZaicodeUiPrefs((state) => state.autoRetryMaxAttempts);
  const qualityPolicy = useZaicodeUiPrefs((state) => state.qualityPolicy);
  const update = useZaicodeUiPrefs((state) => state.update);
  const qualityLevel = qualityPolicy?.global.level ?? "QUALITY_MAX";
  const qualityBudgetHours = qualityPolicy?.global.budgetHours ?? 72;
  const writeQualityPolicy = (level: ZaicodeQualityLevel, budgetHours: number) =>
    update({
      qualityPolicy: {
        version: 1,
        global: { level, budgetHours },
        projects: qualityPolicy?.projects ?? {},
        sessions: qualityPolicy?.sessions ?? {},
        tasks: qualityPolicy?.tasks ?? {},
      },
    });
  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4" data-zaicode-retry-settings>
      <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.retry.failedTurns")}</h2>
      <p className="max-w-[580px] text-foreground-subtle">{fmt("zaicode.settings.retry.intro")}</p>
      <ZaicodePrefCheck
        checked={autoRetry}
        onChange={(value) => update({ autoRetry: value })}
        label={fmt("zaicode.settings.retry.globalDefault")}
        hint={fmt("zaicode.settings.retry.globalHint")}
      />
      <ZaicodePrefStepper
        label={fmt("zaicode.settings.retry.firstAfter")}
        value={intervalSec}
        min={10}
        max={3600}
        step={10}
        suffix=" s"
        disabled={!autoRetry}
        onChange={(value) => update({ autoRetryIntervalSec: value })}
      />
      <ZaicodePrefStepper
        label={fmt("zaicode.settings.retry.giveUpAfter")}
        value={Math.min(maxAttempts, ZAICODE_AUTO_RETRY_HARD_CAP)}
        min={1}
        max={ZAICODE_AUTO_RETRY_HARD_CAP}
        suffix={fmt("zaicode.settings.retry.attemptsSuffix")}
        disabled={!autoRetry}
        onChange={(value) => update({ autoRetryMaxAttempts: value })}
      />
      <h2 className="mt-2 text-ui-lg text-foreground">{fmt("zaicode.settings.retry.budgetTitle")}</h2>
      <p className="max-w-[580px] text-foreground-subtle">{fmt("zaicode.settings.retry.budgetIntro")}</p>
      <ZaicodePrefCheck
        checked={qualityPolicy !== null}
        onChange={(value) =>
          value ? writeQualityPolicy("QUALITY_MAX", 72) : update({ qualityPolicy: null })
        }
        label={fmt("zaicode.settings.retry.customizeOverride")}
        hint={
          qualityPolicy === null
            ? fmt("zaicode.settings.retry.productDefault")
            : fmt("zaicode.settings.retry.customActive", { level: qualityLevel, hours: qualityBudgetHours })
        }
      />
      <ZaicodePrefSegment
        label={fmt("zaicode.settings.retry.qualityLevel")}
        value={qualityLevel}
        options={QUALITY_LEVEL_OPTIONS}
        onChange={(level) => writeQualityPolicy(level, qualityBudgetHours)}
      />
      <ZaicodePrefSegment
        label={fmt("zaicode.settings.retry.campaignBudget")}
        value={String(qualityBudgetHours)}
        options={ZAICODE_QUALITY_BUDGET_PRESETS_HOURS.map((hours) => ({
          value: String(hours),
          label: `${hours} h`,
        }))}
        onChange={(hours) => writeQualityPolicy(qualityLevel, Number(hours))}
      />
    </section>
  );
}
