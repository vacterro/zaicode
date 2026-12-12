import { Fragment } from "react";
import { FolderOpen, RefreshCw } from "lucide-react";
import { openZaicodeCustomizationFolder, refreshZaicodeCustomSounds, useZaicodeCustomSounds } from "@/zaicode/zaicodeCustomSounds.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * "Your sounds folder" on the Sounds page (T-126, SRC-089): where the folder is, how many sounds are in it right
 * now, one button to open it. The list is live (the desktop watches the folder), so there is nothing to press
 * after dropping a file in; "Scan again" exists for the day a file system does not announce its changes.
 * Nothing is shown without the desktop app, which is the only one that has such a folder.
 */

const button = "flex items-center gap-1 border border-border px-1.5 py-px text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground";

/** A folder path that wraps after a separator ("...customization\" / "sounds"), not inside a name ("sound" / "s"). */
export function ZaicodeWrappedPath({ path }: { path: string }) {
  const parts = path.split(/(?<=[\\/])/);
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {part}
          {index < parts.length - 1 ? <wbr /> : null}
        </Fragment>
      ))}
    </>
  );
}

export function ZaicodeCustomSoundsStrip() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const { available, info, mine, truncated } = useZaicodeCustomSounds();
  if (!available || !info) return null;
  return (
    <div className="mt-2 flex flex-col gap-1 border border-border/60 bg-background px-2 py-1 text-ui-xs" data-zaicode-custom-sounds>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-foreground-subtle">{fmt("zaicode.settings.customSounds.yourFolder")}</span>
        <span className="min-w-[12rem] flex-1 select-text text-foreground [overflow-wrap:anywhere]" title={info.soundsDir}>
          <ZaicodeWrappedPath path={info.soundsDir} />
        </span>
        <span className="tabular-nums text-foreground-subtle">{mine.length === 1 ? fmt("zaicode.settings.customSounds.oneSound") : fmt("zaicode.settings.customSounds.countSounds", { count: mine.length })}</span>
        <button type="button" className={button} title={fmt("zaicode.settings.customSounds.openFolderTitle")} onClick={() => void openZaicodeCustomizationFolder({ kind: "sounds" })}>
          <FolderOpen className="size-3" />
          {fmt("zaicode.settings.customSounds.openFolder")}
        </button>
        <button type="button" className={button} title={fmt("zaicode.settings.customSounds.lookAgain")} onClick={() => void refreshZaicodeCustomSounds()}>
          <RefreshCw className="size-3" />
          {fmt("zaicode.settings.customSounds.scanAgain")}
        </button>
      </div>
      <div className="text-foreground-subtlest">
        {fmt("zaicode.settings.customSounds.dropHint")}
        {truncated ? fmt("zaicode.settings.customSounds.truncatedNote") : ""}
      </div>
    </div>
  );
}
