import { create } from "zustand";
import {
  isRemoteWorkspaceIdentity,
  isZaicodeSaipenOn,
  resolveWorkspaceKey,
  zaicodeSaipenChoice,
  ZAICODE_SAIPEN_SWITCH_DEFAULT,
  type ZaicodeSaipenSwitch,
  type ZaicodeSaipenSwitchChange,
} from "@zcode/shared";
import type { ZaicodeContinueCommand } from "./zaicodeContinue.js";
import { useZaicodeSessionBriefs } from "./zaicodeSessionBriefStore.js";

/** T-815: the window's copy of the SAIPEN switch. Electron main owns the file and answers. */
export interface ZaicodeSaipenSwitchBridge {
  getZaicodeSaipenSwitch?(): Promise<ZaicodeSaipenSwitch>;
  changeZaicodeSaipenSwitch?(change: ZaicodeSaipenSwitchChange): Promise<ZaicodeSaipenSwitch>;
  onZaicodeSaipenSwitchChanged?(callback: (state: ZaicodeSaipenSwitch) => void): () => void;
}

export function zaicodeSaipenSwitchBridge(): ZaicodeSaipenSwitchBridge | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as unknown as { zcode?: ZaicodeSaipenSwitchBridge }).zcode;
}

export const useZaicodeSaipenSwitch = create<{ state: ZaicodeSaipenSwitch }>(() => ({
  state: ZAICODE_SAIPEN_SWITCH_DEFAULT,
}));

const take = (state: ZaicodeSaipenSwitch) => useZaicodeSaipenSwitch.setState({ state });

/** Once per window, at import: the first paint should already know what is off. */
export function connectZaicodeSaipenSwitch(bridge = zaicodeSaipenSwitchBridge()): void {
  if (!bridge?.getZaicodeSaipenSwitch) return;
  bridge.onZaicodeSaipenSwitchChanged?.(take);
  // Unreadable = everything stays on, exactly as before the switch existed.
  void bridge.getZaicodeSaipenSwitch().then(take, () => undefined);
}
connectZaicodeSaipenSwitch();

/** The switch works for projects on this computer: a remote Host has no access to main's file. */
export function canSwitchZaicodeSaipen(workspaceIdentity?: string): boolean {
  return (
    Boolean(zaicodeSaipenSwitchBridge()?.changeZaicodeSaipenSwitch) &&
    !isRemoteWorkspaceIdentity(workspaceIdentity ?? "")
  );
}

export function useZaicodeSaipenOn(
  workspacePath: string,
  workspaceIdentity?: string,
  sessionId?: string | null,
): boolean {
  return useZaicodeSaipenSwitch(({ state }) =>
    isZaicodeSaipenOn(state, {
      workspaceKey: resolveWorkspaceKey({ workspacePath, workspaceIdentity }),
      sessionId,
    }),
  );
}

/** What was chosen at each level, for the menu that shows all of them. */
export function useZaicodeSaipenLevels(workspaceKey: string, sessionId?: string | null) {
  const state = useZaicodeSaipenSwitch((store) => store.state);
  return {
    byDefault: state.byDefault,
    project: zaicodeSaipenChoice(state, { workspaceKey }),
    session: sessionId ? zaicodeSaipenChoice(state, { sessionId }) : ("inherit" as const),
  };
}

/**
 * The smallest change that turns SAIPEN on here: a chat that was switched off
 * on its own follows its project again, otherwise the project is switched on.
 */
export function zaicodeSaipenTurnOnChange(scope: {
  workspaceKey: string;
  sessionId?: string | null;
}): ZaicodeSaipenSwitchChange {
  const { state } = useZaicodeSaipenSwitch.getState();
  const { workspaceKey, sessionId } = scope;
  if (sessionId && zaicodeSaipenChoice(state, { sessionId }) === "off") {
    const projectOn = isZaicodeSaipenOn(state, { workspaceKey });
    return { scope: "session", sessionId, choice: projectOn ? "inherit" : "on" };
  }
  return { scope: "project", workspaceKey, choice: state.byDefault ? "inherit" : "on" };
}

/**
 * The composer's power button: SAIPEN off in this project. A chat switched on
 * by itself would keep it on, so that chat goes back to the project's choice.
 * The store is never touched; switching on again finds everything as it was.
 */
export function zaicodeSaipenTurnOffChanges(scope: {
  workspaceKey: string;
  sessionId?: string | null;
}): ZaicodeSaipenSwitchChange[] {
  const { state } = useZaicodeSaipenSwitch.getState();
  const { workspaceKey, sessionId } = scope;
  const changes: ZaicodeSaipenSwitchChange[] = [{ scope: "project", workspaceKey, choice: "off" }];
  if (sessionId && zaicodeSaipenChoice(state, { sessionId }) === "on") {
    changes.push({ scope: "session", sessionId, choice: "inherit" });
  }
  return changes;
}

export async function changeZaicodeSaipen(change: ZaicodeSaipenSwitchChange): Promise<void> {
  const next = await zaicodeSaipenSwitchBridge()?.changeZaicodeSaipenSwitch?.(change);
  if (next) take(next);
}

/**
 * The planners pick SAIPEN's `cc` by project; one session can be switched off
 * on its own. There `cc` is nobody's command: the session is continued like one
 * without SAIPEN, by its own unfinished goal, else by the word "continue". The
 * word alone starts a turn and leaves a goal the last exit parked, parked (T38).
 */
export function zaicodeCommandForSaipenSwitch(
  command: ZaicodeContinueCommand,
  scope: { workspaceKey: string; sessionId: string },
): ZaicodeContinueCommand {
  if (isZaicodeSaipenOn(useZaicodeSaipenSwitch.getState().state, scope)) return command;
  const saipenOnly =
    (command.kind === "text" && command.text === "cc") ||
    (command.kind === "goal" && command.objective === "cc all");
  if (!saipenOnly) return command;
  const brief = useZaicodeSessionBriefs
    .getState()
    .sessions.find((session) => session.sessionId === scope.sessionId);
  return brief?.goalObjective && brief.goalStatus && brief.goalStatus !== "complete"
    ? { kind: "goal", objective: brief.goalObjective }
    : { kind: "text", text: "continue" };
}
