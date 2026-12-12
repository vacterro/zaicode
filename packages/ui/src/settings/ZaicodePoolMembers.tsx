import { Play } from "lucide-react";
import type { ReactNode } from "react";
import { formatZaicodeSoundLength, zaicodeSoundDisplayName, zaicodeSoundEntry } from "@/zaicode/zaicodeSoundCatalog.js";
import { useZaicodeCustomSounds } from "@/zaicode/zaicodeCustomSounds.js";
import { removeZaicodePoolMember, toggleZaicodePoolPin } from "@/zaicode/zaicodeSoundPoolActions.js";
import { zaicodePoolForSelection, zaicodeSetPoolWeight, type ZaicodeSoundEventDef, type ZaicodeSoundEventSetting } from "@/zaicode/zaicodeSoundSettingsModel.js";
import { normalizeZaicodePool } from "@/zaicode/zaicodeSoundPools.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * The pool's line, without any audio in it (T-127): the members, their weights and shares, and the way to add. It takes the
 * adding control and the "listen" action from ZaicodeSoundPoolControls, so this part renders (and is tested) on its own.
 */

/** In a pool the row's own sound cell is not "the sound": it says how many there are, and the line below is where they are chosen. */
export function ZaicodePoolSummary({ row }: { row: ZaicodeSoundEventSetting }) {
  const { intl } = useZCodeIntl();
  const count = row.pool.length;
  return (
    <div
      data-zaicode-pool-summary
      className="flex min-w-0 items-center gap-1 border border-dashed border-border px-1 py-0.5 text-ui-xs text-foreground-subtle"
      title={intl.formatMessage({ id: "zaicode.settings.pool.intro" })}
    >
      <span className="min-w-0 flex-1 truncate">{count === 0 ? intl.formatMessage({ id: "zaicode.settings.pool.empty" }) : count === 1 ? intl.formatMessage({ id: "zaicode.settings.pool.oneSoundLabel" }) : intl.formatMessage({ id: "zaicode.settings.pool.count" }, { count })}</span>
    </div>
  );
}

/**
 * One control adds sounds (`add`, the picker in its several-choice mode: each pick is a member, the list stays open), and the
 * members are always listed under it -- name, length, a way to hear it, weight, the share it really gets, remove. The
 * percentages are the EFFECTIVE ones (the same numbers the pick walks), so they always add up to 100% and describe what will
 * play. Pinning a share only means something with two or more members, so the button appears then (or while a member is
 * pinned, so it can be let go).
 */
export function ZaicodePoolMembers({
  event,
  row,
  add,
  onListen,
}: {
  event: ZaicodeSoundEventDef;
  row: ZaicodeSoundEventSetting;
  add: ReactNode;
  onListen: (soundId: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const folder = useZaicodeCustomSounds();
  // A stored `missing` flag is re-read against the layers, so a member whose file came back (a restored
  // personal library) is selectable again instead of reading "file not found" (T-416). `folder.version` is
  // read so a file dropped in or removed while the panel is open redraws the verdicts.
  void folder.version;
  const plan = normalizeZaicodePool(zaicodePoolForSelection(row.pool));
  const many = row.pool.length > 1;
  /**
   * Nothing can answer this id: the stored flag says so and no layer has the file now, or it is a file of the
   * customization folder that the last scan did not list. An id the personal layer answers is never "gone".
   */
  const gone = (id: string, flagged: boolean) => {
    const known = zaicodeSoundEntry(id) !== undefined;
    if (flagged) return !known;
    return folder.available && folder.loaded && id.startsWith("customization:") && !known;
  };
  return (
    <div className="col-span-full flex flex-col gap-1 pl-6" data-zaicode-pool={event.id}>
      <div className="flex flex-wrap items-center gap-2">
        {add}
        <span className="text-foreground-subtle" data-zaicode-pool-count>
          {row.pool.length === 0
            ? fmt("zaicode.settings.pool.emptyHint")
            : row.pool.length === 1
              ? fmt("zaicode.settings.pool.oneSound")
              : `${fmt("zaicode.settings.pool.manySounds", { count: row.pool.length })}${plan.selectable < row.pool.length ? fmt("zaicode.settings.pool.canPlaySuffix", { count: plan.selectable }) : ""}${fmt("zaicode.settings.pool.weightedLine")}`}
        </span>
      </div>
      {row.pool.length > 0 ? (
        <div className="flex flex-col gap-1 border border-border/60 p-1" data-zaicode-pool-members>
          {plan.shares.map((share) => {
            const entry = row.pool.find((candidate) => candidate.id === share.id)!;
            const info = zaicodeSoundEntry(share.id);
            const notFound = gone(share.id, share.missing);
            return (
              <div key={share.id} className="flex items-center gap-2" data-zaicode-pool-member={share.id}>
                <button
                  type="button"
                  className="flex size-5 shrink-0 items-center justify-center border border-border text-foreground-subtle hover:bg-hover hover:text-foreground"
                  title={fmt("zaicode.settings.pool.listenTitle")}
                  aria-label={fmt("zaicode.settings.pool.listenLabel", { name: zaicodeSoundDisplayName(share.id) })}
                  onClick={() => onListen(share.id)}
                >
                  <Play className="size-3" />
                </button>
                <span className="min-w-0 flex-1 truncate" title={share.id}>
                  {zaicodeSoundDisplayName(share.id)}
                  {notFound ? <span className="ml-1 text-foreground-subtlest">{fmt("zaicode.settings.pool.fileNotFound")}</span> : null}
                </span>
                {info ? <span className="w-9 shrink-0 text-right text-[10px] tabular-nums text-foreground-subtlest">{formatZaicodeSoundLength(info.seconds)}</span> : null}
                <input
                  type="number"
                  min={0}
                  max={1000}
                  value={entry.weight}
                  aria-label={fmt("zaicode.settings.pool.weightOf", { name: zaicodeSoundDisplayName(share.id) })}
                  className="w-16 border border-border bg-background px-1 text-foreground"
                  onChange={(change) => zaicodeSetPoolWeight(event.id, share.id, Number(change.target.value))}
                />
                <span className="w-16 text-right tabular-nums text-foreground-subtle">{share.percent.toFixed(2)}%</span>
                {many || entry.locked ? (
                  <button
                    type="button"
                    className="border border-border px-1 text-foreground-subtlest hover:bg-hover"
                    title={fmt("zaicode.settings.pool.keepFixed")}
                    onClick={() => toggleZaicodePoolPin(event.id, share.id)}
                  >
                    {entry.locked ? fmt("zaicode.settings.pool.pinned") : fmt("zaicode.settings.pool.pin")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="border border-border px-1 text-foreground-subtlest hover:bg-hover"
                  title={fmt("zaicode.settings.pool.removeTitle")}
                  onClick={() => removeZaicodePoolMember(event.id, share.id)}
                >
                  {fmt("zaicode.settings.pool.remove")}
                </button>
              </div>
            );
          })}
          {many ? <p className="text-foreground-subtlest">{fmt("zaicode.settings.pool.weightsNote")}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
