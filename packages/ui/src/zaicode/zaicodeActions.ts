import { create } from "zustand";
import { resolveWorkspaceKey } from "@zcode/shared";
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";

/**
 * App-wide ZAICODE actions that need the tab store (open Settings on a
 * section, open Help). The runtime component registers the opener once; any
 * module, hotkey or menu can then call these without a React context.
 */

export interface ZaicodeSaipenTarget {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
}

interface ZaicodeActionsState {
  openSettings: (() => void) | null;
  setOpenSettings: (open: (() => void) | null) => void;
  /** Opens the ZAICODE workspace view (registered by the shell layout). */
  openZaicodeView: (() => void) | null;
  setOpenZaicodeView: (open: (() => void) | null) => void;
  /** T-802: "Icons..." in a menu: the workspace view opens with its icon editor; the view clears it. */
  iconEditorWanted: boolean;
  setIconEditorWanted: (wanted: boolean) => void;
  /** Opens SAIHOME (registered by the shell layout). */
  openZaicodeHome: (() => void) | null;
  setOpenZaicodeHome: (open: (() => void) | null) => void;
  /** Opens the AI Director panel (registered by the shell layout). */
  openAIDirector: (() => void) | null;
  setOpenAIDirector: (open: (() => void) | null) => void;
  /** Reveals the chat after a validated root-level new-task action. */
  openChat: (() => void) | null;
  setOpenChat: (open: (() => void) | null) => void;
  openSaipen: ((target?: ZaicodeSaipenTarget) => boolean) | null;
  setOpenSaipen: (open: ((target?: ZaicodeSaipenTarget) => boolean) | null) => void;
  saipenSidebar: ZaicodeSaipenTarget | null;
  setSaipenSidebar: (target: ZaicodeSaipenTarget | null) => void;
  /** The main view on screen now, mirrored by the shell (sidebar highlights read it). */
  mainView: string;
  setMainView: (view: string) => void;
  /**
   * T-620: the project a caller asked the EMBEDDED Director workspace to show.
   * It is presentation state only -- it never creates a campaign, session or job.
   */
  directorSelection: { workspaceKey: string; workspacePath: string; requestId: number } | null;
  setDirectorSelection: (
    selection: { workspaceKey: string; workspacePath: string; requestId: number } | null,
  ) => void;
}

export const useZaicodeActions = create<ZaicodeActionsState>((set) => ({
  openSettings: null,
  setOpenSettings: (openSettings) => set({ openSettings }),
  openZaicodeView: null,
  setOpenZaicodeView: (openZaicodeView) => set({ openZaicodeView }),
  iconEditorWanted: false,
  setIconEditorWanted: (iconEditorWanted) => set({ iconEditorWanted }),
  openZaicodeHome: null,
  setOpenZaicodeHome: (openZaicodeHome) => set({ openZaicodeHome }),
  openAIDirector: null,
  setOpenAIDirector: (openAIDirector) => set({ openAIDirector }),
  openChat: null,
  setOpenChat: (openChat) => set({ openChat }),
  openSaipen: null,
  // 聊天接管 Board 后必须移除草稿 portal，否则旧项目与当前项目会同时显示。
  setOpenSaipen: (openSaipen) =>
    set(openSaipen ? { openSaipen, saipenSidebar: null } : { openSaipen }),
  saipenSidebar: null,
  setSaipenSidebar: (saipenSidebar) => set({ saipenSidebar }),
  mainView: "chat",
  setMainView: (mainView) => set({ mainView }),
  directorSelection: null,
  setDirectorSelection: (directorSelection) => set({ directorSelection }),
}));

/** Opens SAIHOME from anywhere (menu line, hotkey, tray). No side effects beyond the view change. */
export function openZaicodeHomeView(): boolean {
  const open = useZaicodeActions.getState().openZaicodeHome;
  if (!open) return false;
  open();
  return true;
}

/** Opens the AI Director panel from anywhere (sidebar, hotkey). No side effects beyond the view change. */
export function openAIDirectorView(): boolean {
  const open = useZaicodeActions.getState().openAIDirector;
  if (!open) return false;
  open();
  return true;
}

/**
 * T-620: open the EMBEDDED Director workspace on one project.
 *
 * A presentation action: it switches the main view and records which project
 * to select. It never opens a window, Host, campaign, session or model job.
 */
export function openAIDirectorForWorkspace(workspaceKey: string, workspacePath: string): boolean {
  if (!workspaceKey && !workspacePath) return openAIDirectorView();
  const state = useZaicodeActions.getState();
  state.setDirectorSelection({
    workspaceKey,
    workspacePath,
    requestId: (state.directorSelection?.requestId ?? 0) + 1,
  });
  return openAIDirectorView();
}

export function openZaicodeSaipenView(workspacePath?: string, workspaceIdentity?: string): boolean {
  const state = useZaicodeActions.getState();
  const target = workspacePath ? { workspacePath, workspaceIdentity } : undefined;
  if (state.openSaipen) {
    state.setSaipenSidebar(null);
    return state.openSaipen(target);
  }
  // 只有没有聊天面板的草稿才由全局检查器处理。
  if (
    target &&
    state.saipenSidebar &&
    resolveWorkspaceKey(state.saipenSidebar) === resolveWorkspaceKey(target)
  ) {
    state.setSaipenSidebar(null);
    return true;
  }
  // A centered draft has no visible workspace pane. Keep the inspected project explicit.
  if (!target) return false;
  state.setSaipenSidebar(target);
  return true;
}

/** Opens the ZAICODE workspace (agents, queue, SCHEDULER) from anywhere. */
export function openZaicodeWorkspaceView(): boolean {
  const open = useZaicodeActions.getState().openZaicodeView;
  if (!open) return false;
  open();
  return true;
}

/** Opens the icon editor, which lives beside the ZAICODE workspace. */
export function openZaicodeIconEditor(): boolean {
  useZaicodeActions.getState().setIconEditorWanted(true);
  return openZaicodeWorkspaceView();
}

export function openZaicodeSettings(section?: SettingsSectionId): boolean {
  const open = useZaicodeActions.getState().openSettings;
  if (!open) return false;
  if (section) setPendingSettingsSection(section);
  open();
  return true;
}

const HELP_TOPIC_KEY = "zaicode-help-topic";
/** Live channel for "show me this topic now", for when Help is already open. */
export const ZAICODE_HELP_TOPIC_EVENT = "zcode:zaicode-help-topic";

/** Subscribes to "show this topic now". Returns an unsubscribe function. */
export function onZaicodeHelpTopicRequest(listener: (topic: string) => void): () => void {
  const handler = (event: Event) => {
    const topic = (event as CustomEvent<string>).detail;
    if (typeof topic === "string" && topic) listener(topic);
  };
  window.addEventListener(ZAICODE_HELP_TOPIC_EVENT, handler);
  return () => window.removeEventListener(ZAICODE_HELP_TOPIC_EVENT, handler);
}

/** Opens ZAICODE Help, optionally scrolled to one topic id. */
export function openZaicodeHelp(topic?: string): boolean {
  // SRC-060: sessionStorage alone was not enough. The help section consumed the
  // stored topic once on mount, so pressing Shift+F1 while Help was already
  // open stored the id and nothing read it -- the operator got no movement at
  // all. Fire the live channel as well, so the jump works whether Help is
  // opening now or is already on screen.
  if (topic) {
    try {
      sessionStorage.setItem(HELP_TOPIC_KEY, topic);
    } catch {
      // The event below still carries it.
    }
    try {
      window.dispatchEvent(new CustomEvent<string>(ZAICODE_HELP_TOPIC_EVENT, { detail: topic }));
    } catch {
      // No window (tests): the settings deep link still works.
    }
  }
  return openZaicodeSettings("zaicodeHelp");
}

export function takeZaicodeHelpTopic(): string | null {
  try {
    const topic = sessionStorage.getItem(HELP_TOPIC_KEY);
    sessionStorage.removeItem(HELP_TOPIC_KEY);
    return topic;
  } catch {
    return null;
  }
}
