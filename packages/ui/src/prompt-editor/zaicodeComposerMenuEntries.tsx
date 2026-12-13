import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { createStore, useStore } from "zustand";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";

/**
 * T-802: a control of the message box that the operator moved out of the
 * toolbar is a line of the strip's ⋯ menu instead. The control stays the owner
 * of its value and handlers and publishes the line; the menu only draws it.
 * Without a menu in this composer (no project picked, a plain edit box) the
 * control stays where it was, so nothing is ever unreachable.
 */
export interface ZaicodeComposerMenuEntry {
  label: string;
  /** What holds now, said beside the label. */
  current: string;
  disabled?: boolean;
  value: string;
  options: readonly { value: string; label: string }[];
  onSelect: (value: string) => void;
  /** An on/off line of its own; with no options it is the whole entry. */
  check?: { label: string; checked: boolean; onChange: (checked: boolean) => void };
}

export type ZaicodeComposerMenuSlot = "thinking" | "mode";

const SLOT_ORDER: readonly ZaicodeComposerMenuSlot[] = ["thinking", "mode"];

interface MenuState {
  /** How many ⋯ menus this composer has mounted. */
  menus: number;
  entries: Partial<Record<ZaicodeComposerMenuSlot, ZaicodeComposerMenuEntry>>;
}

const createMenuStore = () => createStore<MenuState>(() => ({ menus: 0, entries: {} }));
type MenuStore = ReturnType<typeof createMenuStore>;

/** Read by a toolbar that stands outside any composer: no menu, so nothing moves. */
const NO_COMPOSER = createMenuStore();
const MenuStoreContext = createContext<MenuStore>(NO_COMPOSER);

export function ZaicodeComposerMenuProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createMenuStore);
  return <MenuStoreContext.Provider value={store}>{children}</MenuStoreContext.Provider>;
}

/** Called by the ⋯ menu's owner: while it is mounted, moved controls have somewhere to go. */
export function useZaicodeComposerMenuPresence(): void {
  const store = useContext(MenuStoreContext);
  useEffect(() => {
    store.setState((state) => ({ menus: state.menus + 1 }));
    return () => store.setState((state) => ({ menus: state.menus - 1 }));
  }, [store]);
}

/**
 * Publishes `entry` (memoized by the caller) while `moved` and a menu exists.
 * @returns whether the toolbar must leave the control out.
 */
export function useZaicodeComposerMenuEntry(
  slot: ZaicodeComposerMenuSlot,
  entry: ZaicodeComposerMenuEntry | null,
  moved: boolean,
): boolean {
  const store = useContext(MenuStoreContext);
  const hasMenu = useStore(store, (state) => state.menus > 0);
  const inMenu = moved && hasMenu;
  useEffect(() => {
    if (!inMenu || !entry) return;
    store.setState((state) => ({ entries: { ...state.entries, [slot]: entry } }));
    return () =>
      store.setState((state) => {
        const { [slot]: _gone, ...rest } = state.entries;
        return { entries: rest };
      });
  }, [entry, inMenu, slot, store]);
  return inMenu;
}

/** The moved controls as menu lines; draws nothing when none is moved. */
export function ZaicodeComposerMenuEntries() {
  const entries = useStore(useContext(MenuStoreContext), (state) => state.entries);
  const shown = SLOT_ORDER.flatMap((slot) => {
    const entry = entries[slot];
    return entry ? [{ slot, entry }] : [];
  });
  if (shown.length === 0) return null;
  return (
    <>
      {shown.map(({ slot, entry }) => (
        <MenuEntry key={slot} slot={slot} entry={entry} />
      ))}
      <DropdownMenuSeparator />
    </>
  );
}

function MenuEntry({
  slot,
  entry,
}: {
  slot: ZaicodeComposerMenuSlot;
  entry: ZaicodeComposerMenuEntry;
}) {
  const check = entry.check ? (
    <DropdownMenuCheckboxItem
      checked={entry.check.checked}
      disabled={entry.disabled}
      onCheckedChange={(checked) => entry.check?.onChange(checked === true)}
      className="text-ui-xs"
      data-zaicode-composer-entry={entry.options.length === 0 ? slot : undefined}
    >
      {entry.check.label}
    </DropdownMenuCheckboxItem>
  ) : null;
  if (entry.options.length === 0) return check;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger
        disabled={entry.disabled}
        className="text-ui-xs"
        data-zaicode-composer-entry={slot}
      >
        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
        <span className="text-foreground-subtle">{entry.current}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent>
          {check}
          {check ? <DropdownMenuSeparator /> : null}
          <DropdownMenuRadioGroup value={entry.value} onValueChange={entry.onSelect}>
            {entry.options.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                {option.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}
