import { useRef, useState } from "react";
import { ChevronDown, ChevronUp, Ellipsis, GripVertical, Pencil } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { ZaicodeIcon, setZaicodeIconOverride, useZaicodeIconOverrides, type ZaicodeIconSlot } from "./zaicodeIconSlots.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.js";
import { ZaicodeLayoutElementMenuItems } from "./ZaicodeLayoutElementMenu.js";
import {
  ZAICODE_LAYOUT_BARS,
  ZAICODE_LAYOUT_GROUPS_MAX,
  ZAICODE_LAYOUT_LABEL_MAX,
  ZAICODE_LAYOUT_RELEVANT_IDS,
  ZAICODE_LAYOUT_WHENS,
  createZaicodeLayoutGroup,
  dropZaicodeLayoutEntry,
  isZaicodeLayoutGroupRef,
  normalizeZaicodeLayoutWhen,
  patchZaicodeLayoutEntry,
  shiftZaicodeLayoutEntry,
  useZaicodeLayout,
  zaicodeLayoutEditorRows,
  zaicodeLayoutGroupIcon,
  zaicodeLayoutGroupLabel,
  zaicodeLayoutGroupRef,
  type ZaicodeLayoutBarId,
  type ZaicodeLayoutEntry,
  type ZaicodeLayoutGroupRef,
  type ZaicodeLayoutItemDef,
  type ZaicodeLayoutList,
} from "./zaicodeLayoutPrefs.js";

/** T-134: which icon slot each button / line draws (a button looks the same in the header and the footer). */
const TOOL_ICON_SLOTS: Readonly<Record<string, ZaicodeIconSlot>> = {
  usage: "tool.usage",
  home: "tool.home",
  back: "tool.back",
  forward: "tool.forward",
  focusCycle: "tool.focusCycle",
  cycleArrows: "tool.next",
  menu: "tool.menu",
  search: "tool.search",
  newTask: "tool.newTask",
  timers: "tool.timers",
  help: "tool.help",
  mute: "tool.mute",
  palette: "tool.palette",
  workers: "tool.workers",
  dispatch: "tool.dispatch",
  settings: "tool.settings",
  problip: "tool.problip",
  protrail: "tool.protrail",
};
const FOOTER_ICON_SLOTS: Readonly<Record<string, ZaicodeIconSlot>> = { ...TOOL_ICON_SLOTS, settings: "footer.settings" };
const NAV_ICON_SLOTS: Readonly<Record<string, ZaicodeIconSlot>> = {
  saihome: "nav.saihome",
  zaicode: "nav.zaicode",
  scheduler: "nav.scheduler",
  search: "nav.search",
  plugins: "nav.plugins",
  timers: "nav.timers",
  help: "nav.help",
  workers: "nav.workers",
  settings: "nav.settings",
};

/** Which icon slots the rows of each bar can give away. The title bar's widgets draw their own faces. */
const BAR_ICON_SLOTS: Readonly<Record<ZaicodeLayoutBarId, Readonly<Record<string, ZaicodeIconSlot>>>> = {
  header: TOOL_ICON_SLOTS,
  nav: NAV_ICON_SLOTS,
  footer: FOOTER_ICON_SLOTS,
  title: {},
};

/** The icon cell of a row: shows the element's icon; a click opens the inline field below. */
function IconCell({ slot, open, onToggle, label }: { slot: ZaicodeIconSlot; open: boolean; onToggle: () => void; label: string }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const overridden = Boolean(useZaicodeIconOverrides()[slot]);
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={fmt("zaicode.layout.editor.iconOf", { label })}
      title={overridden ? fmt("zaicode.layout.editor.ownIconTitle") : fmt("zaicode.layout.editor.giveIconTitle")}
      className={cn(
        "flex size-5 shrink-0 items-center justify-center border text-foreground-subtle hover:bg-hover hover:text-foreground",
        overridden ? "border-[var(--zaicode-highlight,var(--color-border-hover))]" : "border-transparent",
      )}
      onClick={onToggle}
    >
      <ZaicodeIcon slot={slot} className="size-3.5" />
    </button>
  );
}

function IconField({ slot, label }: { slot: ZaicodeIconSlot; label: string }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const value = useZaicodeIconOverrides()[slot] ?? "";
  return (
    <div className="flex items-center gap-1 pb-1 pl-9" data-zaicode-layout-icon={slot}>
      <input
        autoFocus
        className="min-w-0 flex-1 border border-border bg-background px-1 text-foreground"
        placeholder={fmt("zaicode.layout.editor.ownIconPlaceholder")}
        aria-label={fmt("zaicode.layout.editor.ownIconFor", { label })}
        value={value}
        onChange={(event) => setZaicodeIconOverride(slot, event.target.value)}
      />
      {value ? (
        <button type="button" className="border border-border px-1 text-foreground-subtle hover:bg-hover" onClick={() => setZaicodeIconOverride(slot, "")}>
          {fmt("zaicode.layout.editor.builtInWord")}
        </button>
      ) : null}
    </div>
  );
}

const ROW_BUTTON = "flex size-4 items-center justify-center text-foreground-subtle hover:bg-hover disabled:opacity-30";

/**
 * Edits one bar: tick to show, drag the grip (or ▲▼) to move, drop a tool on a
 * group to put it inside, the icon to give it your own, "when" for the moments
 * it shows (T-134), and ⋯ for everything else the element's own right-click
 * menu does (T-802) -- so the whole layout can be arranged from the keyboard.
 * Used in the right-click panels and in Settings -> Layout.
 */
export function ZaicodeLayoutBarEditor({ bar, renameId = null }: { bar: ZaicodeLayoutBarId; renameId?: string | null }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const { key, defs } = ZAICODE_LAYOUT_BARS[bar];
  const list = useZaicodeLayout((state) => state[key]) as ZaicodeLayoutList<string>;
  const setBar = useZaicodeLayout((state) => state.setBar);
  const resetBar = useZaicodeLayout((state) => state.resetBar);
  const undo = useZaicodeLayout((state) => state.undo);
  const canUndo = useZaicodeLayout((state) => state.undoStack.length > 0);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [iconOpen, setIconOpen] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(renameId);
  // A name being typed keeps the focus when the ⋯ menu that asked for it closes.
  const renameAsked = useRef(false);
  const write = (next: ZaicodeLayoutList<string>) => setBar(bar, next);
  const builtinName = (entry: ZaicodeLayoutEntry<string>): string => {
    if (isZaicodeLayoutGroupRef(entry.id)) return zaicodeLayoutGroupLabel({ id: entry.id }, fmt);
    const def = (defs as readonly ZaicodeLayoutItemDef<string>[]).find((item) => item.id === entry.id);
    return def ? fmt(def.labelId) : entry.id;
  };
  const hintOf = (entry: ZaicodeLayoutEntry<string>): string => {
    const def = (defs as readonly ZaicodeLayoutItemDef<string>[]).find((item) => item.id === entry.id);
    return def ? fmt(def.hintId) : fmt("zaicode.layout.editor.groupHint");
  };
  const rename = (entry: ZaicodeLayoutEntry<string>, text: string) => {
    const label = text.trim().slice(0, ZAICODE_LAYOUT_LABEL_MAX);
    const next = label && label !== builtinName(entry) ? label : undefined;
    if (next !== entry.label) write(patchZaicodeLayoutEntry(list, entry.id, { label: next }));
    setRenaming(null);
  };
  const addGroup = () => {
    const made = createZaicodeLayoutGroup(list, { label: "" });
    if (!made) return;
    write(made.list);
    setRenaming(zaicodeLayoutGroupRef(made.groupId));
  };
  const groups = list.filter((entry) => isZaicodeLayoutGroupRef(entry.id)).length;
  return (
    <div className="flex flex-col gap-px text-ui-xs" data-zaicode-layout-editor={bar}>
      {zaicodeLayoutEditorRows(list).map(({ entry, depth }) => {
        const group = isZaicodeLayoutGroupRef(entry.id);
        const slot = group ? null : (BAR_ICON_SLOTS[bar][entry.id] ?? null);
        const name = builtinName(entry);
        const when = normalizeZaicodeLayoutWhen(entry.when);
        return (
          <div key={entry.id} className={cn("flex flex-col", depth === 1 && "pl-4")} data-zaicode-layout-row={entry.id}>
            <div
              draggable
              onDragStart={(event) => {
                setDragging(entry.id);
                event.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={(event) => {
                if (dragging === null) return;
                event.preventDefault();
                setOver(entry.id);
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragging !== null && dragging !== entry.id) write(dropZaicodeLayoutEntry(list, dragging, entry.id));
                setDragging(null);
                setOver(null);
              }}
              onDragEnd={() => {
                setDragging(null);
                setOver(null);
              }}
              className={cn(
                "flex items-center gap-1 border px-1 py-px",
                over === entry.id && dragging !== null ? "border-[var(--zaicode-highlight,var(--color-border-hover))]" : "border-transparent",
                dragging === entry.id && "opacity-50",
              )}
              title={hintOf(entry)}
            >
              <GripVertical className="size-3 shrink-0 cursor-grab text-foreground-subtlest" />
              <Checkbox
                checked={entry.visible}
                aria-label={fmt("zaicode.layout.editor.showLabel", { label: name })}
                onCheckedChange={(value) => write(patchZaicodeLayoutEntry(list, entry.id, { visible: Boolean(value) }))}
              />
              {slot ? (
                <IconCell slot={slot} label={name} open={iconOpen === entry.id} onToggle={() => setIconOpen(iconOpen === entry.id ? null : entry.id)} />
              ) : (
                <span className="flex size-5 shrink-0 items-center justify-center text-foreground-subtle">
                  {group ? <ZaicodeIcon slot={zaicodeLayoutGroupIcon(entry as ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>)} className="size-3.5" /> : null}
                </span>
              )}
              {renaming === entry.id ? (
                <input
                  autoFocus
                  className="min-w-0 flex-1 border border-border bg-background px-0.5 text-foreground"
                  defaultValue={entry.label ?? name}
                  maxLength={ZAICODE_LAYOUT_LABEL_MAX}
                  aria-label={fmt("zaicode.layout.editor.nameOf", { label: name })}
                  onFocus={(event) => event.currentTarget.select()}
                  onBlur={(event) => rename(entry, event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") rename(entry, event.currentTarget.value);
                    if (event.key === "Escape") {
                      event.stopPropagation();
                      setRenaming(null);
                    }
                  }}
                />
              ) : (
                <span
                  className={cn("min-w-12 flex-1 truncate", entry.visible ? "text-foreground" : "text-foreground-subtlest", group && "font-semibold")}
                  title={entry.label ? fmt("zaicode.layout.editor.builtInNameTitle", { own: entry.label, label: name }) : hintOf(entry)}
                  onDoubleClick={() => setRenaming(entry.id)}
                >
                  {entry.label ?? name}
                </span>
              )}
              {renaming !== entry.id ? (
                <button
                  type="button"
                  aria-label={fmt("zaicode.layout.editor.renameLabel", { label: name })}
                  title={fmt("zaicode.layout.editor.renameTitle")}
                  className={ROW_BUTTON}
                  onClick={() => setRenaming(entry.id)}
                >
                  <Pencil className="size-3" />
                </button>
              ) : null}
              <button
                type="button"
                aria-label={fmt("zaicode.layout.editor.moveUp")}
                disabled={!canShift(list, entry, -1)}
                className={ROW_BUTTON}
                onClick={() => write(shiftZaicodeLayoutEntry(list, entry.id, -1, { hidden: true }))}
              >
                <ChevronUp className="size-3" />
              </button>
              <button
                type="button"
                aria-label={fmt("zaicode.layout.editor.moveDown")}
                disabled={!canShift(list, entry, 1)}
                className={ROW_BUTTON}
                onClick={() => write(shiftZaicodeLayoutEntry(list, entry.id, 1, { hidden: true }))}
              >
                <ChevronDown className="size-3" />
              </button>
              <select
                className={cn(
                  "max-w-24 shrink-0 border bg-background px-0.5 text-[10px]",
                  when === "always" ? "border-border text-foreground-subtlest" : "border-[var(--zaicode-highlight,var(--color-border-hover))] text-foreground",
                )}
                value={when}
                aria-label={fmt("zaicode.layout.editor.whenShows", { label: name })}
                title={fmt("zaicode.layout.editor.whenShowsHint", { hint: fmt(`zaicode.layout.when.${when}.hint`) })}
                onChange={(event) => {
                  const next = normalizeZaicodeLayoutWhen(event.target.value);
                  write(patchZaicodeLayoutEntry(list, entry.id, next === "always" ? { when: undefined } : { when: next, pinned: undefined }));
                }}
              >
                {ZAICODE_LAYOUT_WHENS.filter((value) => value !== "relevant" || ZAICODE_LAYOUT_RELEVANT_IDS.has(entry.id)).map((value) => (
                  <option key={value} value={value} title={fmt(`zaicode.layout.when.${value}.hint`)}>
                    {fmt(`zaicode.layout.when.${value}.label`)}
                  </option>
                ))}
              </select>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" aria-label={fmt("zaicode.layout.editor.moreOf", { label: entry.label ?? name })} title={fmt("zaicode.layout.editor.moreTitle")} className={ROW_BUTTON}>
                    <Ellipsis className="size-3" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  className="w-56"
                  align="end"
                  onCloseAutoFocus={(event) => {
                    if (renameAsked.current) event.preventDefault();
                    renameAsked.current = false;
                  }}
                >
                  <ZaicodeLayoutElementMenuItems
                    bar={bar}
                    id={entry.id}
                    onRename={(id) => {
                      renameAsked.current = true;
                      setRenaming(id);
                    }}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {slot && iconOpen === entry.id ? <IconField slot={slot} label={name} /> : null}
          </div>
        );
      })}
      <div className="mt-1 text-foreground-subtlest">
        {fmt("zaicode.layout.editor.footerHelp")}
        {fmt("zaicode.layout.editor.renameHelp")}
      </div>
      <div className="mt-1 flex flex-wrap justify-end gap-1">
        <button type="button" className={FOOT_BUTTON} disabled={groups >= ZAICODE_LAYOUT_GROUPS_MAX} onClick={addGroup}>
          {fmt("zaicode.layout.menu.newGroupOwn")}
        </button>
        <button type="button" className={FOOT_BUTTON} disabled={!canUndo} onClick={undo}>
          {fmt("zaicode.layout.menu.undo")}
        </button>
        <button type="button" className={FOOT_BUTTON} onClick={() => resetBar(bar)}>
          {fmt("zaicode.layout.editor.defaultsWord")}
        </button>
      </div>
    </div>
  );
}

const FOOT_BUTTON = "border border-border px-1 text-foreground-subtle hover:bg-hover disabled:opacity-40";

/** Whether ▲ / ▼ has anywhere to go: past a neighbour on the bar, or inside the same group. */
function canShift(list: ZaicodeLayoutList<string>, entry: ZaicodeLayoutEntry<string>, direction: -1 | 1): boolean {
  const peers = list.filter((item) => item.group === entry.group);
  const at = peers.findIndex((item) => item.id === entry.id) + direction;
  return at >= 0 && at < peers.length;
}

export function ZaicodeHeaderToolsEditor() {
  return <ZaicodeLayoutBarEditor bar="header" />;
}

export function ZaicodeNavItemsEditor() {
  return <ZaicodeLayoutBarEditor bar="nav" />;
}

export function ZaicodeTitleToolsEditor() {
  return <ZaicodeLayoutBarEditor bar="title" />;
}

/** The footer list uses the same row editor; its gear draws the footer's own slot. */
export const ZAICODE_FOOTER_ICON_SLOTS = FOOTER_ICON_SLOTS;
