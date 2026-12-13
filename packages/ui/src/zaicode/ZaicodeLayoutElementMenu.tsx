import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { openZaicodeSettings } from "./zaicodeActions.js";
import { useZaicodeHotkeySettings, zaicodeHotkeyLabel } from "./zaicodeHotkeys.js";
import { ZaicodeIcon } from "./zaicodeIconSlots.js";
import {
  ZAICODE_LAYOUT_BARS,
  ZAICODE_LAYOUT_BUILTIN_GROUP_IDS,
  ZAICODE_LAYOUT_BUILTIN_GROUPS,
  ZAICODE_LAYOUT_FIXED_FACE_IDS,
  ZAICODE_LAYOUT_GROUP_ICONS,
  ZAICODE_LAYOUT_HOTKEYS,
  ZAICODE_LAYOUT_RELEVANT_IDS,
  ZAICODE_LAYOUT_SHOWS,
  ZAICODE_LAYOUT_UNGROUPED_IDS,
  ZAICODE_LAYOUT_WHENS,
  createZaicodeLayoutGroup,
  deleteZaicodeLayoutGroup,
  hiddenZaicodeLayoutEntries,
  isZaicodeLayoutGroupRef,
  moveZaicodeLayoutEntryToGroup,
  normalizeZaicodeLayoutWhen,
  patchZaicodeLayoutEntry,
  pinZaicodeLayoutEntry,
  resetZaicodeLayoutEntry,
  shiftZaicodeLayoutEntry,
  useZaicodeLayout,
  zaicodeLayoutGroupIcon,
  zaicodeLayoutGroupId,
  zaicodeLayoutGroupLabel,
  zaicodeLayoutGroupRef,
  type ZaicodeLayoutBarId,
  type ZaicodeLayoutEntry,
  type ZaicodeLayoutGroupRef,
  type ZaicodeLayoutItemDef,
  type ZaicodeLayoutList,
  type ZaicodeLayoutShow,
} from "./zaicodeLayoutPrefs.js";

/**
 * T-802: what can be done with ONE button, line or group: hide it, keep it on
 * the bar, move it, put it into a group, show it as an icon or a word, choose
 * when it is there. Opened by a right-click on the element (Shift + right-click
 * when the element's own right-click does something), and from the ⋯ button of
 * the same element in the bar's editor, which is the keyboard way.
 */

type Fmt = (id: string, values?: Record<string, string | number>) => string;

export const ZAICODE_LAYOUT_SHOW_LABELS: Readonly<Record<ZaicodeLayoutShow, string>> = {
  icon: "zaicode.layout.show.icon",
  text: "zaicode.layout.show.text",
  both: "zaicode.layout.show.both",
};

function labelOf(bar: ZaicodeLayoutBarId, entry: ZaicodeLayoutEntry<string>, fmt: Fmt): string {
  if (isZaicodeLayoutGroupRef(entry.id))
    return zaicodeLayoutGroupLabel(entry as ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>, fmt);
  const def = (ZAICODE_LAYOUT_BARS[bar].defs as readonly ZaicodeLayoutItemDef<string>[]).find(
    (item) => item.id === entry.id,
  );
  return entry.label ?? (def ? fmt(def.labelId) : entry.id);
}

/** The menu's lines, for whichever menu they are opened in. */
export function ZaicodeLayoutElementMenuItems({
  bar,
  id,
  onRename,
  onArrange,
}: {
  bar: ZaicodeLayoutBarId;
  id: string;
  /** Opens the bar's editor with this element's name being typed. */
  onRename: (id: string) => void;
  /** Opens the bar's editor; absent inside the editor itself. */
  onArrange?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt: Fmt = (key, values) => intl.formatMessage({ id: key }, values);
  const { key, defs } = ZAICODE_LAYOUT_BARS[bar];
  const list = useZaicodeLayout((state) => state[key]) as ZaicodeLayoutList<string>;
  const setBar = useZaicodeLayout((state) => state.setBar);
  const undo = useZaicodeLayout((state) => state.undo);
  const canUndo = useZaicodeLayout((state) => state.undoStack.length > 0);
  const hotkeys = useZaicodeHotkeySettings();
  const entry = list.find((item) => item.id === id);
  if (!entry) return null;

  const group = isZaicodeLayoutGroupRef(entry.id)
    ? (entry as ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>)
    : null;
  const write = (next: ZaicodeLayoutList<string>) => setBar(bar, next);
  const patch = (fields: Parameters<typeof patchZaicodeLayoutEntry<string>>[2]) =>
    write(patchZaicodeLayoutEntry(list, id, fields));
  const vertical = bar === "nav" || Boolean(entry.group);
  const groups = list.filter((item) =>
    isZaicodeLayoutGroupRef(item.id),
  ) as ZaicodeLayoutEntry<ZaicodeLayoutGroupRef>[];
  const freeBuiltins = ZAICODE_LAYOUT_BUILTIN_GROUP_IDS.filter(
    (builtin) => !groups.some((item) => item.id === zaicodeLayoutGroupRef(builtin)),
  );
  const hidden = hiddenZaicodeLayoutEntries(list).filter((item) => item.id !== id);
  const whens = ZAICODE_LAYOUT_WHENS.filter(
    (when) => when !== "relevant" || ZAICODE_LAYOUT_RELEVANT_IDS.has(id),
  );
  const hotkey = group ? undefined : ZAICODE_LAYOUT_HOTKEYS[id];
  const defaultShow: ZaicodeLayoutShow = bar === "nav" ? "both" : "icon";
  const newGroup = (
    kind: Parameters<typeof createZaicodeLayoutGroup<string>>[1],
    rename: boolean,
  ) => {
    const made = createZaicodeLayoutGroup(list, kind, id);
    if (!made) return;
    write(made.list);
    if (rename) onRename(zaicodeLayoutGroupRef(made.groupId));
  };

  return (
    <>
      <DropdownMenuLabel>{labelOf(bar, entry, fmt)}</DropdownMenuLabel>
      <DropdownMenuItem onSelect={() => patch({ visible: !entry.visible })}>
        {fmt(entry.visible ? "zaicode.layout.menu.hide" : "zaicode.layout.menu.unhide")}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => write(pinZaicodeLayoutEntry(list, id, !entry.pinned))}>
        {fmt(entry.pinned ? "zaicode.layout.menu.unpin" : "zaicode.layout.menu.pin")}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => write(shiftZaicodeLayoutEntry(list, id, -1))}>
        {fmt(vertical ? "zaicode.layout.editor.moveUp" : "zaicode.layout.menu.moveLeft")}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => write(shiftZaicodeLayoutEntry(list, id, 1))}>
        {fmt(vertical ? "zaicode.layout.editor.moveDown" : "zaicode.layout.menu.moveRight")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {group ? (
        <>
          <DropdownMenuItem
            onSelect={() =>
              patch({ mode: group.mode === "inline" ? undefined : "inline", open: undefined })
            }
          >
            {fmt(
              group.mode === "inline"
                ? "zaicode.layout.menu.groupAsMenu"
                : "zaicode.layout.menu.groupInline",
            )}
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{fmt("zaicode.layout.menu.icon")}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={zaicodeLayoutGroupIcon(group)}
                onValueChange={(icon) => patch({ icon })}
                className="grid grid-cols-4 gap-0.5"
              >
                {ZAICODE_LAYOUT_GROUP_ICONS.map((slot) => (
                  <DropdownMenuRadioItem
                    key={slot}
                    value={slot}
                    aria-label={slot}
                    className="justify-center px-2"
                  >
                    <ZaicodeIcon slot={slot} />
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </>
      ) : ZAICODE_LAYOUT_UNGROUPED_IDS.has(id) ? null : (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{fmt("zaicode.layout.menu.group")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={entry.group ?? ""}
              onValueChange={(value) =>
                write(moveZaicodeLayoutEntryToGroup(list, id, value || undefined))
              }
            >
              <DropdownMenuRadioItem value="">
                {fmt("zaicode.layout.menu.noGroup")}
              </DropdownMenuRadioItem>
              {groups.map((item) => (
                <DropdownMenuRadioItem key={item.id} value={zaicodeLayoutGroupId(item.id)}>
                  {zaicodeLayoutGroupLabel(item, fmt)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => newGroup({ label: "" }, true)}>
              {fmt("zaicode.layout.menu.newGroupOwn")}
            </DropdownMenuItem>
            {freeBuiltins.length > 0 ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  {fmt("zaicode.layout.menu.newGroup")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {freeBuiltins.map((builtin) => (
                    <DropdownMenuItem key={builtin} onSelect={() => newGroup({ builtin }, false)}>
                      <ZaicodeIcon slot={ZAICODE_LAYOUT_BUILTIN_GROUPS[builtin].icon} />
                      {fmt(ZAICODE_LAYOUT_BUILTIN_GROUPS[builtin].labelId)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : null}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {ZAICODE_LAYOUT_FIXED_FACE_IDS.has(id) ? null : (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{fmt("zaicode.layout.menu.show")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={entry.show ?? defaultShow}
              onValueChange={(show) => patch({ show: show === defaultShow ? undefined : show })}
            >
              {ZAICODE_LAYOUT_SHOWS.map((show) => (
                <DropdownMenuRadioItem key={show} value={show}>
                  {fmt(ZAICODE_LAYOUT_SHOW_LABELS[show])}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>{fmt("zaicode.layout.menu.when")}</DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuRadioGroup
            value={normalizeZaicodeLayoutWhen(entry.when)}
            onValueChange={(when) =>
              patch({
                when: when === "always" ? undefined : when,
                ...(when === "always" ? {} : { pinned: undefined }),
              })
            }
          >
            {whens.map((when) => (
              <DropdownMenuRadioItem
                key={when}
                value={when}
                title={fmt(`zaicode.layout.when.${when}.hint`)}
              >
                {fmt(`zaicode.layout.when.${when}.label`)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuItem onSelect={() => onRename(id)}>
        {fmt("zaicode.layout.menu.rename")}
      </DropdownMenuItem>
      {hotkey ? (
        <DropdownMenuItem onSelect={() => openZaicodeSettings("shortcuts")}>
          <span className="flex-1">{fmt("zaicode.layout.menu.shortcut")}</span>
          <span className="text-ui-xs text-foreground-subtlest">
            {zaicodeHotkeyLabel(hotkey, hotkeys)}
          </span>
        </DropdownMenuItem>
      ) : null}
      {group ? (
        <DropdownMenuItem
          onSelect={() => write(deleteZaicodeLayoutGroup(list, zaicodeLayoutGroupId(group.id)))}
        >
          {fmt("zaicode.layout.menu.deleteGroup")}
        </DropdownMenuItem>
      ) : (
        <DropdownMenuItem
          onSelect={() =>
            write(
              resetZaicodeLayoutEntry(list, id, defs as readonly ZaicodeLayoutItemDef<string>[]),
            )
          }
        >
          {fmt("zaicode.layout.menu.reset")}
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      {hidden.length > 0 ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            {fmt("zaicode.layout.menu.hidden", { count: hidden.length })}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-[60vh] overflow-y-auto">
            {hidden.map((item) => (
              <DropdownMenuItem
                key={item.id}
                onSelect={() => write(patchZaicodeLayoutEntry(list, item.id, { visible: true }))}
              >
                {labelOf(bar, item, fmt)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}
      <DropdownMenuItem disabled={!canUndo} onSelect={undo}>
        {fmt("zaicode.layout.menu.undo")}
      </DropdownMenuItem>
      {onArrange ? (
        <DropdownMenuItem onSelect={onArrange}>
          {fmt("zaicode.layout.menu.arrange")}
        </DropdownMenuItem>
      ) : null}
    </>
  );
}
