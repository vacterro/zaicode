import { useState } from "react";
import { PencilIcon } from "lucide-react";
import { ZaicodePrefCheck, ZaicodePrefSegment, ZaicodePrefStepper } from "@/zaicode/ZaicodePrefControls.js";
import { useZaicodeChatChangeFloater } from "@/zaicode/useZaicodeChatChangeFloater.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZAICODE_FLOATER_LIMITS,
  ZAICODE_FLOATER_STYLES,
  useZaicodeChangeFloaters,
  type ZaicodeChatFloaterStyle,
} from "@/zaicode/zaicodeChangeFloaters.js";

/**
 * Settings -> Highlights & motion -> Change numbers in the chat (SRC-062):
 * the agent's Edit rows play their own +N / -N as files change. Every
 * condition and every timing is the operator's, with demo rows to try them.
 */

const CHAT_STYLES: readonly { value: ZaicodeChatFloaterStyle; labelId: string; hintId?: string }[] = [
  { value: "same", labelId: "zaicode.settings.chatFloater.sameStyle", hintId: "zaicode.settings.chatFloater.styleAbove" },
  ...ZAICODE_FLOATER_STYLES.map((style) => ({ value: style.id, labelId: style.labelId, hintId: style.hintId })),
];

function DemoEditRow({ id, file, counts }: { id: string; file: string; counts: { added: number; removed: number } }) {
  const { intl } = useZCodeIntl();
  const ref = useZaicodeChatChangeFloater(id, counts, { running: true });
  return (
    <div className="flex items-center gap-1.5 border border-border/60 px-2 py-0.5">
      <PencilIcon className="size-3.5 text-foreground-subtle" />
      <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.settings.chatFloater.edit" })}</span>
      <span className="text-foreground">{file}</span>
      <span ref={ref} className="ml-auto inline-flex gap-1 font-mono tabular-nums">
        {counts.added > 0 ? <span className="text-diff-added">+{counts.added}</span> : null}
        {counts.removed > 0 ? <span className="text-diff-removed">-{counts.removed}</span> : null}
      </span>
    </div>
  );
}

const DEMO_FILES = ["WintageInstaller.ps1", "sidebar.tsx", "README.md"] as const;

export function ZaicodeChatFloaterSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const prefs = useZaicodeChangeFloaters();
  const [demo, setDemo] = useState(() => DEMO_FILES.map(() => ({ added: 0, removed: 0 })));
  const off = !prefs.enabled || !prefs.chatEnabled;
  const bump = (rows: readonly number[], added: number, removed: number) =>
    setDemo((current) =>
      current.map((row, index) => (rows.includes(index) ? { added: row.added + added, removed: row.removed + removed } : row)),
    );
  return (
    <section
      className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs"
      data-zaicode-chat-floater-settings
      data-zaicode-help="changes"
    >
      <div>
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.chatFloater.title")}</h2>
        <p className="mt-1 max-w-[620px] text-foreground-subtle">{fmt("zaicode.settings.chatFloater.intro")}</p>
      </div>

      <div className="flex max-w-[720px] flex-col gap-1 border border-border/60 p-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-foreground-subtle">{fmt("zaicode.settings.chatFloater.tryLabel")}</span>
          {(
            [
              ["zaicode.settings.chatFloater.scenarioEdit", [0], 12, 3],
              ["zaicode.settings.chatFloater.scenarioAdd", [1], 40, 0],
              ["zaicode.settings.chatFloater.scenarioRemove", [2], 0, 9],
              ["zaicode.settings.chatFloater.scenarioThree", [0, 1, 2], 5, 2],
              ["zaicode.settings.chatFloater.scenarioRewrite", [0], Math.max(prefs.critAt, 1), 60],
            ] as const
          ).map(([labelId, rows, added, removed]) => (
            <button
              key={labelId}
              type="button"
              className="border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover hover:text-foreground"
              onClick={() => bump(rows, added, removed)}
            >
              {fmt(labelId)}
            </button>
          ))}
        </div>
        {DEMO_FILES.map((file, index) => (
          <DemoEditRow key={file} id={`settings-chat-demo-${file}`} file={file} counts={demo[index]!} />
        ))}
      </div>

      <div className="grid max-w-[720px] grid-cols-1 gap-x-6 gap-y-1.5 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <ZaicodePrefCheck
            checked={prefs.chatEnabled}
            disabled={!prefs.enabled}
            onChange={(chatEnabled) => prefs.update({ chatEnabled })}
            label={fmt("zaicode.settings.chatFloater.playEditRows")}
          />
          <ZaicodePrefCheck
            checked={prefs.chatOnlyVisible}
            disabled={off}
            onChange={(chatOnlyVisible) => prefs.update({ chatOnlyVisible })}
            label={fmt("zaicode.settings.chatFloater.onScreenOnly")}
          />
          <ZaicodePrefCheck
            checked={prefs.chatOnlyFocused}
            disabled={off}
            onChange={(chatOnlyFocused) => prefs.update({ chatOnlyFocused })}
            label={fmt("zaicode.settings.chatFloater.focusOnly")}
          />
          <ZaicodePrefCheck
            checked={prefs.chatFlashRow}
            disabled={off}
            onChange={(chatFlashRow) => prefs.update({ chatFlashRow })}
            label={fmt("zaicode.settings.chatFloater.rowFlash")}
          />
          <ZaicodePrefCheck
            checked={prefs.chatSound}
            disabled={off}
            onChange={(chatSound) => prefs.update({ chatSound })}
            label={fmt("zaicode.settings.chatFloater.soundHint")}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.settings.chatFloater.styleLabel")}
            value={prefs.chatStyle}
            options={CHAT_STYLES.map((s) => ({ value: s.value, label: fmt(s.labelId), ...(s.hintId ? { hint: fmt(s.hintId) } : {}) }))}
            disabled={off}
            onChange={(chatStyle) => prefs.update({ chatStyle })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.smallestChange")}
            value={prefs.chatMinLines}
            min={ZAICODE_FLOATER_LIMITS.chatMinLines[0]}
            max={ZAICODE_FLOATER_LIMITS.chatMinLines[1]}
            step={1}
            format={(lines) => (lines === 0 ? fmt("zaicode.settings.chatFloater.anyValue") : String(lines))}
            disabled={off}
            onChange={(chatMinLines) => prefs.update({ chatMinLines })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.editCountsNew")}
            value={prefs.chatFreshSec}
            min={ZAICODE_FLOATER_LIMITS.chatFreshSec[0]}
            max={ZAICODE_FLOATER_LIMITS.chatFreshSec[1]}
            step={5}
            suffix=" s"
            disabled={off}
            onChange={(chatFreshSec) => prefs.update({ chatFreshSec })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.waitBeforePlay")}
            value={prefs.chatDelayMs}
            min={ZAICODE_FLOATER_LIMITS.chatDelayMs[0]}
            max={ZAICODE_FLOATER_LIMITS.chatDelayMs[1]}
            step={50}
            format={(ms) => (ms === 0 ? fmt("zaicode.settings.chatFloater.atOnce") : `${(ms / 1000).toFixed(2)} s`)}
            disabled={off}
            onChange={(chatDelayMs) => prefs.update({ chatDelayMs })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.betweenEdits")}
            value={prefs.chatStaggerMs}
            min={ZAICODE_FLOATER_LIMITS.chatStaggerMs[0]}
            max={ZAICODE_FLOATER_LIMITS.chatStaggerMs[1]}
            step={50}
            format={(ms) => `${(ms / 1000).toFixed(2)} s`}
            disabled={off}
            onChange={(chatStaggerMs) => prefs.update({ chatStaggerMs })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.mostWaiting")}
            value={prefs.chatQueueMax}
            min={ZAICODE_FLOATER_LIMITS.chatQueueMax[0]}
            max={ZAICODE_FLOATER_LIMITS.chatQueueMax[1]}
            disabled={off}
            onChange={(chatQueueMax) => prefs.update({ chatQueueMax })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.floatDistance")}
            value={prefs.chatDistancePx}
            min={ZAICODE_FLOATER_LIMITS.chatDistancePx[0]}
            max={ZAICODE_FLOATER_LIMITS.chatDistancePx[1]}
            step={2}
            suffix="px"
            disabled={off}
            onChange={(chatDistancePx) => prefs.update({ chatDistancePx })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.howLongStays")}
            value={prefs.chatDurationMs}
            min={ZAICODE_FLOATER_LIMITS.chatDurationMs[0]}
            max={ZAICODE_FLOATER_LIMITS.chatDurationMs[1]}
            step={100}
            format={(ms) => `${(ms / 1000).toFixed(1)} s`}
            disabled={off}
            onChange={(chatDurationMs) => prefs.update({ chatDurationMs })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.chatFloater.sizeLabel")}
            value={prefs.chatScalePct}
            min={ZAICODE_FLOATER_LIMITS.chatScalePct[0]}
            max={ZAICODE_FLOATER_LIMITS.chatScalePct[1]}
            step={10}
            suffix="%"
            disabled={off}
            onChange={(chatScalePct) => prefs.update({ chatScalePct })}
          />
        </div>
      </div>
    </section>
  );
}
