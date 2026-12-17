import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Mail } from "lucide-react";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { ZAICODE_SAIPEN_CONTINUE_COMMAND, useZaicodeSaipen } from "@/zaicode/zaicodeSaipen.js";
import { useZaicodeSaimailDesk } from "@/zaicode/zaicodeSaimail.js";
import { saimailBriefPrompt } from "@/zaicode/zaicodeSaimailModel.js";
import { openZaicodeSaipenView } from "./zaicodeActions.js";
import { ZaicodeSaipenSwitchMenuItems } from "./ZaicodeSaipenSwitchMenu.js";
import { useZaicodeSaipenOn } from "./zaicodeSaipenSwitch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Replaces the upstream Plugins preview in ZAICODE: the chip shows the
 * project's SAIPEN position (ticket · phase) and opens the shortcut table.
 * Picking a shortcut puts it into the composer; the user sends it with Enter.
 */
export function ZaicodeSaipenMenu({
  workspacePath,
  workspaceIdentity,
  onInsertCommand,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  onInsertCommand: (command: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const saipen = useZaicodeSaipen(workspacePath, workspaceIdentity);
  const saipenOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity);
  const { mailbox, desk } = useZaicodeSaimailDesk(saipen?.task ?? null);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const position = saipen
    ? [saipen.task, saipen.phase].filter(Boolean).join(" · ") || "SAIPEN"
    : fmt(saipenOn ? "zaicode.saipenMenu.notInitialized" : "zaicode.saipenSwitch.offChip");

  return (
    <div className="flex shrink-0 items-center gap-px">
      <Button
        type="button"
        variant="ghost"
        onClick={() => openZaicodeSaipenView(workspacePath, workspaceIdentity)}
        title={fmt("zaicode.saipenMenu.openFilesTitle")}
        data-zaicode-phase-chip
      >
        <span className="whitespace-nowrap">{position}</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="default"
            className="shrink-0 gap-1.5 bg-transparent pl-3 pr-2 text-ui-base/relaxed text-foreground hover:bg-surface-hover focus-visible:bg-surface-hover"
            data-zaicode-saipen-menu=""
            title={saipen?.nextAction ? fmt("zaicode.saipenMenu.nextTitle", { action: saipen.nextAction }) : fmt("zaicode.saipenMenu.shortcutsWord")}
          >
            <span className="whitespace-nowrap">SAIPEN</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="bottom" className="w-72 max-w-[calc(100vw-2rem)]">
          {saipen ? (
            <>
              <DropdownMenuLabel className="truncate text-ui-xs font-normal text-foreground-subtle">
                {fmt("zaicode.saipenMenu.nextShort")} {saipen.nextAction ?? "—"}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                title={intl.formatMessage({
                  id: "zaicode.saipenContinue.title",
                  defaultMessage: "cc: SAIPEN continues the open goal in THIS session. Shift+click: empties this session first.",
                })}
                onSelect={() => onInsertCommand(ZAICODE_SAIPEN_CONTINUE_COMMAND)}
              >
                <span className="min-w-0 flex-1 truncate">
                  {intl.formatMessage({ id: "zaicode.saipenContinue.word", defaultMessage: "CONTINUE" })}
                </span>
                <DropdownMenuShortcut className="font-mono">{ZAICODE_SAIPEN_CONTINUE_COMMAND}</DropdownMenuShortcut>
              </DropdownMenuItem>
              {mailbox && desk ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    title={fmt("zaicode.saipenMenu.readDeskTitle")}
                    onSelect={() =>
                      onInsertCommand(
                        saimailBriefPrompt({
                          projectRoot: workspacePath,
                          workspace: mailbox,
                          seat: desk.seat,
                        }),
                      )
                    }
                  >
                    <Mail className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate">{fmt("zaicode.saipenMenu.readDeskWord")}</span>
                    <DropdownMenuShortcut className="tabular-nums">
                      {fmt("zaicode.saipenMenu.unreadShortcut", { count: desk.unread.length })}
                    </DropdownMenuShortcut>
                  </DropdownMenuItem>
                </>
              ) : (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    title={fmt("zaicode.saipenMenu.saimailPitch")}
                    onSelect={() => {
                      setPendingSettingsSection("zaicode");
                      openSettingsTab();
                    }}
                  >
                    <Mail className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate">{fmt("zaicode.saipenMenu.setUpSaimail")}</span>
                    <DropdownMenuShortcut>{mailbox ? fmt("zaicode.saipenMenu.notMailbox") : fmt("zaicode.saipenMenu.offWord")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                </>
              )}
            </>
          ) : saipenOn ? (
            <DropdownMenuLabel className="text-ui-xs font-normal text-foreground-subtle">
              {intl.formatMessage({
                id: "zaicode.saipenMenu.noStore",
                defaultMessage: "No SAIPEN store here. The project's owner opts in with saipen init --claude.",
              })}
            </DropdownMenuLabel>
          ) : (
            <DropdownMenuLabel className="text-ui-xs font-normal text-foreground-subtle">
              {fmt("zaicode.saipenSwitch.offNote")}
            </DropdownMenuLabel>
          )}
          <ZaicodeSaipenSwitchMenuItems
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
