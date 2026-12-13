import type { ZaicodeScreenMode } from "@zcode/shared";
import { DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@/components/ui/dropdown-menu.js";
import { setZaicodeScreen, setZaicodeSize, useZaicodeAppearance, type ZaicodeSizeMode } from "./zaicodeAppearance.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * SRC-062: how ZAICODE draws for the screen it is on. Pixel mode is made for a
 * Full HD screen; a 2K-4K screen scaled 150 % and up does not need it (and
 * 1:1 pixels would halve the interface), a small laptop screen needs room.
 * Auto decides both by the screen the window is on, and re-decides when the
 * window moves to another monitor.
 */

const SCREEN_CHOICES: readonly { value: ZaicodeScreenMode; label: string; hint: string; labelId: string; hintId: string }[] = [
  { value: "auto", label: "Screen: auto", hint: "Pixels on a Full HD screen, smooth on a 2K-4K screen scaled 150 % and up", labelId: "zaicode.screenMenu.autoLabel", hintId: "zaicode.screenMenu.autoHint" },
  { value: "pixel", label: "Screen: pixels", hint: "Always pixel mode: 1:1 device pixels, bitmap fonts, no antialiasing", labelId: "zaicode.screenMenu.pixelsLabel", hintId: "zaicode.screenMenu.pixelsHint" },
  { value: "smooth", label: "Screen: smooth", hint: "Windows scaling, smooth icons and images", labelId: "zaicode.screenMenu.smoothLabel", hintId: "zaicode.screenMenu.smoothHint" },
];
const SIZE_CHOICES: readonly { value: ZaicodeSizeMode; label: string; hint: string; labelId: string; hintId: string }[] = [
  { value: "auto", label: "Size: auto", hint: "Compact on a small screen (a 1366x768 laptop, Full HD at 150 %)", labelId: "zaicode.screenMenu.sizeAutoLabel", hintId: "zaicode.screenMenu.sizeAutoHint" },
  { value: "normal", label: "Size: normal", hint: "The normal text sizes", labelId: "zaicode.screenMenu.sizeNormalLabel", hintId: "zaicode.screenMenu.sizeNormalHint" },
  { value: "compact", label: "Size: compact", hint: "Every interface text one pixel smaller", labelId: "zaicode.screenMenu.sizeCompactLabel", hintId: "zaicode.screenMenu.sizeCompactHint" },
];

/** Screen mode: the window's look at once; the 1:1 text scale of pixel mode on the next start. */
function chooseScreen(mode: ZaicodeScreenMode): void {
  setZaicodeScreen(mode);
  const bridge = (window as unknown as { zcode?: { setZaicodePixelExact?(mode: ZaicodeScreenMode): Promise<unknown> } }).zcode;
  void bridge?.setZaicodePixelExact?.(mode).catch(() => undefined);
}

function useFmt() {
  const { intl } = useZCodeIntl();
  return (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
}

/** Pixels or smooth, and what holds on the screen the window is on now. */
export function ZaicodeScreenMenuItems() {
  const fmt = useFmt();
  const { screen, crisp, compact } = useZaicodeAppearance();
  return (
    <>
      <DropdownMenuLabel className="text-foreground-subtle" data-zaicode-screen-state={crisp ? "pixel" : "smooth"}>
        {fmt("zaicode.screenMenu.nowLine", {
          mode: fmt(crisp ? "zaicode.screenMenu.nowPixels" : "zaicode.screenMenu.nowSmooth"),
          size: fmt(compact ? "zaicode.screenMenu.nowCompact" : "zaicode.screenMenu.nowNormal"),
        })}
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup value={screen} onValueChange={(value) => chooseScreen(value as ZaicodeScreenMode)}>
        {SCREEN_CHOICES.map((choice) => (
          <DropdownMenuRadioItem key={choice.value} value={choice.value} title={fmt(choice.hintId)} onSelect={(event) => event.preventDefault()}>
            {fmt(choice.labelId)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );
}

/** Interface density: the text sizes, normal or one pixel smaller. */
export function ZaicodeSizeMenuItems() {
  const fmt = useFmt();
  const { size } = useZaicodeAppearance();
  return (
    <DropdownMenuRadioGroup value={size} onValueChange={(value) => setZaicodeSize(value as ZaicodeSizeMode)}>
      {SIZE_CHOICES.map((choice) => (
        <DropdownMenuRadioItem key={choice.value} value={choice.value} title={fmt(choice.hintId)} onSelect={(event) => event.preventDefault()}>
          {fmt(choice.labelId)}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}
