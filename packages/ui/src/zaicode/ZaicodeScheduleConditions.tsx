import { useEffect, useRef, useState } from "react";
import { ZAICODE_HIT_AND_GO_PROMPT, type ZaicodeAutostartJob, type ZaicodeScheduleBeforeRun, type ZaicodeScheduleOrder } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Switch } from "@/components/ui/switch.js";
import { useZaicodeSchedulerMarks } from "./zaicodeSchedulerMarks.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { uiLocale } from "@/i18n/activeText.js";

/**
 * Two parts of a schedule row (SRC-044 / SRC-046):
 * - the prompt as a growing text box without a length cap (whole audits fit;
 *   a long prompt reaches a CLI worker as a file, see buildZaicodeWorkerCommand);
 * - its conditions: what to clear out first, idle-only, project order, and
 *   "only the sessions I marked".
 */

const PROMPT_MIN_ROWS = 2;
const PROMPT_MAX_HEIGHT = "40vh";

export function ZaicodeSchedulePrompt({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setDraft(value), [value]);
  // Grows with the text up to 40% of the window, then scrolls.
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${box.scrollHeight + 2}px`;
  }, [draft]);
  return (
    <div className="flex flex-col gap-0.5">
      <textarea
        ref={ref}
        rows={PROMPT_MIN_ROWS}
        className="w-full resize-y border border-border bg-background px-1 py-0.5 text-foreground"
        style={{ maxHeight: PROMPT_MAX_HEIGHT }}
        placeholder={fmt("zaicode.scheduler.conditionsPromptPlaceholder", { prompt: ZAICODE_HIT_AND_GO_PROMPT })}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft !== value) onChange(draft);
        }}
        data-zaicode-schedule-prompt=""
      />
      {draft.length > 500 ? (
        <span className="text-right text-foreground-subtlest tabular-nums">{fmt("zaicode.scheduler.conditionsCharacters", { count: draft.length.toLocaleString(uiLocale()) })}</span>
      ) : null}
    </div>
  );
}

function Choice<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: readonly { value: T; labelId: string; titleId: string }[];
  onChange: (value: T) => void;
}) {
  const { intl } = useZCodeIntl();
  return (
    <div className="flex flex-wrap gap-px">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={intl.formatMessage({ id: option.titleId })}
          className={cn(
            "border px-1.5 py-0.5",
            option.value === value
              ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
              : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
          )}
          onClick={() => onChange(option.value)}
        >
          {intl.formatMessage({ id: option.labelId })}
        </button>
      ))}
    </div>
  );
}

const BEFORE: readonly { value: ZaicodeScheduleBeforeRun; labelId: string; titleId: string }[] = [
  { value: "none", labelId: "zaicode.scheduler.before.none.label", titleId: "zaicode.scheduler.before.none.title" },
  { value: "stopWeaker", labelId: "zaicode.scheduler.before.stopWeaker.label", titleId: "zaicode.scheduler.before.stopWeaker.title" },
  { value: "stopAll", labelId: "zaicode.scheduler.before.stopAll.label", titleId: "zaicode.scheduler.before.stopAll.title" },
];

const ORDER: readonly { value: ZaicodeScheduleOrder; labelId: string; titleId: string }[] = [
  { value: "problems", labelId: "zaicode.scheduler.order.problems.label", titleId: "zaicode.scheduler.order.problems.title" },
  { value: "list", labelId: "zaicode.scheduler.order.list.label", titleId: "zaicode.scheduler.order.list.title" },
];

export function ZaicodeScheduleConditions({
  job,
  inApp,
  onChange,
}: {
  job: ZaicodeAutostartJob;
  /** START / an in-app model / an agent (not a subscription CLI). */
  inApp: boolean;
  onChange: (patch: Partial<ZaicodeAutostartJob>) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const marked = useZaicodeSchedulerMarks((state) => Object.keys(state.marks).length);
  return (
    <div className="flex flex-wrap items-center gap-2 text-foreground-subtle" data-zaicode-schedule-conditions="">
      <span title={fmt("zaicode.scheduler.beforeTitle")}>{fmt("zaicode.scheduler.beforeLabel")}</span>
      <Choice value={job.beforeRun} options={BEFORE} onChange={(beforeRun) => onChange({ beforeRun })} />
      <label className="flex items-center gap-1" title={fmt("zaicode.scheduler.onlyIdleTitle")}>
        <Switch checked={job.onlyWhenIdle} onCheckedChange={(onlyWhenIdle) => onChange({ onlyWhenIdle })} />
        {fmt("zaicode.scheduler.onlyIdle")}
      </label>
      {job.targetKind === "section" ? (
        <>
          <span>{fmt("zaicode.scheduler.orderLabel")}</span>
          <Choice value={job.order} options={ORDER} onChange={(order) => onChange({ order })} />
        </>
      ) : null}
      {inApp ? (
        <label
          className="flex items-center gap-1"
          title={fmt("zaicode.scheduler.onlyMarkedTitle")}
        >
          <Switch checked={job.onlyMarked} onCheckedChange={(onlyMarked) => onChange({ onlyMarked })} />
          {fmt("zaicode.scheduler.onlyMarked", { count: marked })}
        </label>
      ) : null}
    </div>
  );
}
