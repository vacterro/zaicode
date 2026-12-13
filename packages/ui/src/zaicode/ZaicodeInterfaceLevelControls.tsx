import { RotateCcw, Undo2 } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { openZaicodeSettings } from "./zaicodeActions.js";
import { ZAICODE_INTERFACE_LEVELS, type ZaicodeInterfaceLevel } from "./zaicodeInterfaceLevels.js";
import { useZaicodeInterfaceLevel } from "./zaicodeInterfaceLevelStore.js";

function useFmt() {
  const { intl } = useZCodeIntl();
  return (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
}

/** Simple / Advanced / Expert as menu lines, with the way back and the two pages that arrange things by hand. */
export function ZaicodeInterfaceLevelMenuItems() {
  const fmt = useFmt();
  const { level, previous, edited, apply, restore } = useZaicodeInterfaceLevel();
  const stay = (event: Event) => event.preventDefault();
  return (
    <>
      <DropdownMenuRadioGroup
        value={level ?? ""}
        onValueChange={(next) => {
          // The line that is already chosen must not wipe what was changed by hand since.
          if (next !== level) apply(next as ZaicodeInterfaceLevel);
        }}
      >
        {ZAICODE_INTERFACE_LEVELS.map((entry) => (
          <DropdownMenuRadioItem
            key={entry}
            value={entry}
            title={fmt(`zaicode.interfaceLevel.${entry}Hint`)}
            onSelect={stay}
            data-zaicode-interface-level={entry}
          >
            {fmt(`zaicode.interfaceLevel.${entry}`)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={!level || edited.length === 0}
        onSelect={(event) => {
          stay(event);
          if (level) apply(level);
        }}
        title={fmt("zaicode.interfaceLevel.resetAllHint")}
      >
        <RotateCcw className="size-3.5" />
        {fmt("zaicode.interfaceLevel.resetAll")}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!previous}
        onSelect={(event) => {
          stay(event);
          restore();
        }}
        title={fmt("zaicode.interfaceLevel.restoreHint")}
      >
        <Undo2 className="size-3.5" />
        {fmt("zaicode.interfaceLevel.restore")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => void openZaicodeSettings("zaicodeLayout")}>
        {fmt("zaicode.appearanceMenu.openPage", { page: fmt("settings.zaicodeLayout.title") })}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void openZaicodeSettings("zaicodeSidebar")}>
        {fmt("zaicode.appearanceMenu.openPage", { page: fmt("settings.zaicodeSidebar.title") })}
      </DropdownMenuItem>
    </>
  );
}

/** Settings -> Layout & home, first block: the three levels, what was changed by hand since, and the way back. */
export function ZaicodeInterfaceLevelPanel() {
  const fmt = useFmt();
  const { level, previous, edited, apply, restore, resetArea } = useZaicodeInterfaceLevel();
  return (
    <div
      className="flex max-w-[640px] flex-col gap-2"
      data-zaicode-interface-levels={level ?? "own"}
    >
      <div
        className="grid gap-2 sm:grid-cols-3"
        role="radiogroup"
        aria-label={fmt("zaicode.interfaceLevel.title")}
      >
        {ZAICODE_INTERFACE_LEVELS.map((entry) => (
          <button
            key={entry}
            type="button"
            role="radio"
            aria-checked={level === entry}
            data-zaicode-interface-level={entry}
            className={cn(
              "flex flex-col gap-1 border p-2 text-left",
              level === entry
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected"
                : "border-border hover:bg-hover",
            )}
            onClick={() => {
              if (level !== entry) apply(entry);
            }}
          >
            <span className="text-ui-sm text-foreground">
              {fmt(`zaicode.interfaceLevel.${entry}`)}
            </span>
            <span className="text-foreground-subtle">
              {fmt(`zaicode.interfaceLevel.${entry}Hint`)}
            </span>
          </button>
        ))}
      </div>
      {level === null ? (
        <p className="text-foreground-subtle">{fmt("zaicode.interfaceLevel.own")}</p>
      ) : null}
      {edited.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1" data-zaicode-interface-edited>
          <span className="text-foreground-subtle">{fmt("zaicode.interfaceLevel.edited")}</span>
          {edited.map((area) => (
            <Button
              key={area}
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-1.5 text-ui-xs"
              title={fmt("zaicode.interfaceLevel.resetAreaHint")}
              onClick={() => resetArea(area)}
            >
              <RotateCcw className="size-3" />
              {fmt(`zaicode.interfaceLevel.area.${area}`)}
            </Button>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!previous}
          title={fmt("zaicode.interfaceLevel.restoreHint")}
          onClick={restore}
        >
          <Undo2 className="size-3.5" />
          {fmt("zaicode.interfaceLevel.restore")}
        </Button>
        <span className="min-w-0 flex-1 text-foreground-subtle">
          {fmt("zaicode.interfaceLevel.presetsNote")}
        </span>
      </div>
    </div>
  );
}
