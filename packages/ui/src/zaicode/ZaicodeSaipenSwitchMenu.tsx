import {
  isZaicodeSaipenOn,
  resolveWorkspaceKey,
  type ZaicodeSaipenChoice,
  type ZaicodeSaipenSwitchChange,
} from "@zcode/shared";
import { Power, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeSaipen, useZaicodeSaipenRefresh } from "./zaicodeSaipen.js";
import {
  canSwitchZaicodeSaipen,
  changeZaicodeSaipen,
  useZaicodeSaipenLevels,
  useZaicodeSaipenOn,
  useZaicodeSaipenSwitch,
  zaicodeSaipenSwitchBridge,
  zaicodeSaipenTurnOnChange,
} from "./zaicodeSaipenSwitch.js";
import { useZaicodeRunningSessions } from "./zaicodeSidebarPrefs.js";

interface SwitchScope {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Adds "SAIPEN in this chat"; a draft has no session to switch yet. */
  sessionId?: string | null;
}

function useFmt() {
  const { intl } = useZCodeIntl();
  return (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
}

/** Sends one change to main; a refusal is shown, never swallowed. */
function useChange() {
  const fmt = useFmt();
  return (change: ZaicodeSaipenSwitchChange): Promise<void> =>
    changeZaicodeSaipen(change).catch((error: unknown) => {
      toast(fmt("zaicode.saipenSwitch.failed", { reason: describe(error) }));
    });
}

/** "Turn SAIPEN on" wherever a surface says it is off: lifts the choice that holds it off. */
export function useZaicodeSaipenTurnOn({ workspacePath, workspaceIdentity, sessionId }: SwitchScope) {
  const change = useChange();
  const workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  return () => change(zaicodeSaipenTurnOnChange({ workspaceKey, sessionId }));
}

/**
 * T-815: the operator's switch for SAIPEN, the same entries in the header menu,
 * the composer's ⋯ menu and the project's ⋯ menu. Chat beats project, project
 * beats the app default.
 */
export function ZaicodeSaipenSwitchMenuItems({
  withWipe = true,
  ...scope
}: SwitchScope & { withWipe?: boolean }) {
  const fmt = useFmt();
  const { workspacePath, workspaceIdentity, sessionId } = scope;
  const workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  const levels = useZaicodeSaipenLevels(workspaceKey, sessionId);
  const projectOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity);
  const sessionOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity, sessionId);
  const ticket = useZaicodeSaipen(workspacePath, workspaceIdentity, sessionId)?.doing?.id;
  const change = useChange();
  const wipe = useZaicodeSaipenWipe(scope);
  if (!workspacePath || !canSwitchZaicodeSaipen(workspaceIdentity)) return null;
  const word = (on: boolean) => fmt(on ? "zaicode.saipenSwitch.on" : "zaicode.saipenSwitch.off");
  const choose = async (next: ZaicodeSaipenSwitchChange) => {
    const wasOn = sessionOn;
    await change(next);
    const on = isZaicodeSaipenOn(useZaicodeSaipenSwitch.getState().state, { workspaceKey, sessionId });
    // Off takes no obligation away: the claimed ticket waits in `.saipen/`.
    if (wasOn && !on && ticket) toast(fmt("zaicode.saipenSwitch.keepsTicket", { ticket }));
  };
  return (
    <>
      <DropdownMenuSeparator />
      <ChoiceMenu
        scope="project"
        label={fmt("zaicode.saipenSwitch.project")}
        hint={fmt("zaicode.saipenSwitch.projectHint")}
        state={word(projectOn)}
        choice={levels.project}
        inherit={fmt("zaicode.saipenSwitch.fromApp", { state: word(levels.byDefault) })}
        onChoose={(choice) => void choose({ scope: "project", workspaceKey, choice })}
      >
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={levels.byDefault}
          onCheckedChange={(on) => void choose({ scope: "app", on: on === true })}
          title={fmt("zaicode.saipenSwitch.appHint")}
          data-zaicode-saipen-switch="app"
        >
          {fmt("zaicode.saipenSwitch.app")}
        </DropdownMenuCheckboxItem>
      </ChoiceMenu>
      {sessionId ? (
        <ChoiceMenu
          scope="session"
          label={fmt("zaicode.saipenSwitch.session")}
          hint={fmt("zaicode.saipenSwitch.sessionHint")}
          state={word(sessionOn)}
          choice={levels.session}
          inherit={fmt("zaicode.saipenSwitch.fromProject", { state: word(projectOn) })}
          onChoose={(choice) => void choose({ scope: "session", sessionId, choice })}
        />
      ) : null}
      {withWipe ? (
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => void wipe()}
          title={fmt("zaicode.saipenSwitch.wipeHint")}
          data-zaicode-saipen-wipe=""
        >
          <Trash2 className="size-3.5" />
          {fmt("zaicode.saipenSwitch.wipe")}
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

function ChoiceMenu({
  scope,
  label,
  hint,
  state,
  choice,
  inherit,
  onChoose,
  children,
}: {
  scope: "project" | "session";
  label: string;
  hint: string;
  /** What holds now, whoever decided it. */
  state: string;
  choice: ZaicodeSaipenChoice;
  inherit: string;
  onChoose: (choice: ZaicodeSaipenChoice) => void;
  children?: ReactNode;
}) {
  const fmt = useFmt();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger title={hint} data-zaicode-saipen-switch={scope}>
        <Power className="size-3.5" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="text-foreground-subtle">{state}</span>
      </DropdownMenuSubTrigger>
      {/* The menus scroll: without the portal the submenu is cut at their edge. */}
      <DropdownMenuPortal>
        <DropdownMenuSubContent>
          <DropdownMenuRadioGroup
            value={choice}
            onValueChange={(value) => onChoose(value as ZaicodeSaipenChoice)}
          >
            <DropdownMenuRadioItem value="inherit">{inherit}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="on">{fmt("zaicode.saipenSwitch.on")}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="off">{fmt("zaicode.saipenSwitch.off")}</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          {children}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

/** Deletes the project's `.saipen/` (to the Recycle Bin) after naming exactly what goes. */
function useZaicodeSaipenWipe({ workspacePath, workspaceIdentity }: SwitchScope) {
  const fmt = useFmt();
  const confirm = useConfirmDialog();
  const recheck = useZaicodeSaipenRefresh(workspacePath, workspaceIdentity);
  const workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  /** A working agent would write the folder right back, half old and half new. */
  const refuseWhileWorking = (): boolean => {
    const working = useZaicodeRunningSessions
      .getState()
      .sessions.filter((session) => session.workspaceKey === workspaceKey).length;
    if (working > 0) toast(fmt("zaicode.saipenSwitch.wipeWorking", { count: working }));
    return working > 0;
  };
  return async (): Promise<void> => {
    const bridge = zaicodeSaipenSwitchBridge();
    if (!bridge?.inspectZaicodeSaipenFolder || !bridge.trashZaicodeSaipenFolder) return;
    if (refuseWhileWorking()) return;
    try {
      const info = await bridge.inspectZaicodeSaipenFolder(workspacePath);
      if (!info) {
        toast(fmt("zaicode.saipenSwitch.wipeNothing"));
        return;
      }
      if (info.refusal) {
        toast(fmt(`zaicode.saipenSwitch.refused.${info.refusal}`, { path: info.path }));
        return;
      }
      const confirmed = await confirm({
        title: fmt("zaicode.saipenSwitch.wipeTitle", { project: projectName(workspacePath) }),
        description: fmt("zaicode.saipenSwitch.wipeBody", {
          path: info.path,
          files: `${info.files}${info.partial ? "+" : ""}`,
          size: `${formatMegabytes(info.bytes)}${info.partial ? "+" : ""}`,
          tickets: info.openTickets ?? "?",
        }),
        confirmLabel: fmt("zaicode.saipenSwitch.wipeConfirm"),
        confirmVariant: "destructive",
      });
      if (!confirmed || refuseWhileWorking()) return;
      await bridge.trashZaicodeSaipenFolder(workspacePath, info.identity);
      recheck();
      toast(fmt("zaicode.saipenSwitch.wipeDone"));
    } catch (error) {
      toast(fmt("zaicode.saipenSwitch.failed", { reason: describe(error) }));
    }
  };
}

function projectName(workspacePath: string): string {
  return workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? workspacePath;
}

export function formatMegabytes(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return `${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
