import {
  isZaicodeSaipenOn,
  resolveWorkspaceKey,
  type ZaicodeSaipenChoice,
  type ZaicodeSaipenSwitchChange,
} from "@zcode/shared";
import { Power } from "lucide-react";
import type { ReactNode } from "react";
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
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeSaipen } from "./zaicodeSaipen.js";
import {
  canSwitchZaicodeSaipen,
  changeZaicodeSaipen,
  useZaicodeSaipenLevels,
  useZaicodeSaipenOn,
  useZaicodeSaipenSwitch,
  zaicodeSaipenTurnOffChanges,
  zaicodeSaipenTurnOnChange,
} from "./zaicodeSaipenSwitch.js";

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
 * The composer's SAIPEN OFF: the project is switched off; a chat that was
 * switched on on its own follows its project again.
 */
export function useZaicodeSaipenTurnOff({ workspacePath, workspaceIdentity, sessionId }: SwitchScope) {
  const change = useChange();
  const workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  return async () => {
    for (const next of zaicodeSaipenTurnOffChanges({ workspaceKey, sessionId })) await change(next);
  };
}

/**
 * T-815: the operator's switch for SAIPEN, the same entries in the header menu,
 * the composer's ⋯ menu and the project's ⋯ menu. Chat beats project, project
 * beats the app default.
 */
export function ZaicodeSaipenSwitchMenuItems(scope: SwitchScope) {
  const fmt = useFmt();
  const { workspacePath, workspaceIdentity, sessionId } = scope;
  const workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  const levels = useZaicodeSaipenLevels(workspaceKey, sessionId);
  const projectOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity);
  const sessionOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity, sessionId);
  const ticket = useZaicodeSaipen(workspacePath, workspaceIdentity, sessionId)?.doing?.id;
  const change = useChange();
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

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
