import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  ZAICODE_SOUND_COOLDOWN_MAX,
  ZAICODE_SOUND_WHENS,
  describeZaicodeSoundConditions,
  normalizeZaicodeSoundWhen,
  type ZaicodeSoundWhen,
} from "@/zaicode/zaicodeSoundConditions.js";
import { setZaicodeSoundEvent, type ZaicodeSoundEventDef, type ZaicodeSoundEventSetting } from "@/zaicode/zaicodeSoundSettingsModel.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * T-134: the "When" cell of a Sounds-table row and the sub-row it unfolds.
 * The cell shows the row's own conditions in two letters (bg = only in the
 * background, fg = only in front, !q = through quiet hours, 30s = cooldown);
 * a dot means "the master rules only".
 */

const WHEN_LABEL_IDS: Record<ZaicodeSoundWhen, { labelId: string; hintId: string }> = {
  always: { labelId: "zaicode.settings.soundCondition.always", hintId: "zaicode.settings.soundCondition.alwaysHint" },
  background: { labelId: "zaicode.settings.soundCondition.background", hintId: "zaicode.settings.soundCondition.backgroundHint" },
  foreground: { labelId: "zaicode.settings.soundCondition.foreground", hintId: "zaicode.settings.soundCondition.foregroundHint" },
};

const COOLDOWN_CHOICES = [0, 5, 15, 30, 60, 300, 900, 3600] as const;

function cooldownLabel(seconds: number, fmt: (id: string, values?: Record<string, string | number>) => string): string {
  if (seconds === 0) return fmt("zaicode.settings.soundCondition.noLimit");
  if (seconds < 60) return fmt("zaicode.settings.soundCondition.oncePerSec", { seconds });
  if (seconds < 3600) return fmt("zaicode.settings.soundCondition.oncePerMin", { minutes: seconds / 60 });
  return fmt("zaicode.settings.soundCondition.oncePerHour");
}

export function ZaicodeSoundConditionButton({
  event,
  row,
  open,
  onToggle,
}: {
  event: ZaicodeSoundEventDef;
  row: ZaicodeSoundEventSetting;
  open: boolean;
  onToggle: () => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const summary = describeZaicodeSoundConditions(row);
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={fmt("zaicode.settings.soundCondition.whenPlaying", { label: fmt(event.labelId) })}
      title={summary ? fmt("zaicode.settings.soundCondition.ownTitle", { summary }) : fmt("zaicode.settings.soundCondition.masterTitle")}
      data-zaicode-sound-when={event.id}
      className={cn(
        "h-5 min-w-0 truncate border px-0.5 text-[10px]",
        summary
          ? "border-[var(--zaicode-highlight,var(--color-border-hover))] text-foreground"
          : "border-border text-foreground-subtlest hover:text-foreground",
        open && "bg-selected",
      )}
      onClick={onToggle}
    >
      {summary || "·"}
    </button>
  );
}

export function ZaicodeSoundConditionRow({ event, row }: { event: ZaicodeSoundEventDef; row: ZaicodeSoundEventSetting }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const when = normalizeZaicodeSoundWhen(row.when);
  const cooldown = row.cooldownSec ?? 0;
  const choices = COOLDOWN_CHOICES.includes(cooldown as (typeof COOLDOWN_CHOICES)[number])
    ? COOLDOWN_CHOICES
    : [...COOLDOWN_CHOICES, cooldown].sort((left, right) => left - right);
  return (
    <div className="col-span-full flex flex-wrap items-center gap-x-3 gap-y-1 pb-1 pl-6 text-foreground-subtle" data-zaicode-sound-conditions={event.id}>
      <span className="text-foreground-subtlest">{fmt("zaicode.settings.soundCondition.whenLine", { label: fmt(event.labelId) })}</span>
      <div className="flex gap-px" role="radiogroup" aria-label={fmt("zaicode.settings.soundCondition.whenAria")}>
        {ZAICODE_SOUND_WHENS.map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={when === value}
            title={fmt(WHEN_LABEL_IDS[value].hintId)}
            className={cn(
              "border px-1 text-[10px]",
              when === value
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                : "border-border text-foreground-subtlest hover:text-foreground",
            )}
            onClick={() => setZaicodeSoundEvent(event.id, { when: value })}
          >
            {fmt(WHEN_LABEL_IDS[value].labelId)}
          </button>
        ))}
      </div>
      <label className="flex items-center gap-1.5 cursor-pointer select-none" title={fmt("zaicode.settings.soundCondition.quietTitle")}>
        <Checkbox
          checked={row.throughQuiet === true}
          onCheckedChange={(val) => setZaicodeSoundEvent(event.id, { throughQuiet: Boolean(val) })}
        />
        {fmt("zaicode.settings.soundCondition.alsoQuiet")}
      </label>
      <label className="flex items-center gap-1" title={fmt("zaicode.settings.soundCondition.cooldownTitle")}>
        {fmt("zaicode.settings.soundCondition.atMost")}
        <select
          className="border border-border bg-background px-0.5 text-foreground"
          value={cooldown}
          onChange={(change) => setZaicodeSoundEvent(event.id, { cooldownSec: Math.min(ZAICODE_SOUND_COOLDOWN_MAX, Number(change.target.value)) })}
        >
          {choices.map((seconds) => (
            <option key={seconds} value={seconds}>
              {cooldownLabel(seconds, fmt)}
            </option>
          ))}
        </select>
      </label>
      {describeZaicodeSoundConditions(row) ? (
        <button
          type="button"
          className="border border-border px-1 text-[10px] text-foreground-subtlest hover:text-foreground"
          title={fmt("zaicode.settings.soundCondition.resetTitle")}
          onClick={() => setZaicodeSoundEvent(event.id, { when: "always", throughQuiet: false, cooldownSec: 0 })}
        >
          {fmt("zaicode.settings.soundCondition.reset")}
        </button>
      ) : null}
    </div>
  );
}
