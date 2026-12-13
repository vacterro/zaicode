import { isZaicodeProductMode } from "@zcode/shared";
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";
import type { QuickPickCommand, QuickPickCommandIcon } from "@/quickpick/quickPickCommands.js";
import {
  openAIDirectorView,
  openZaicodeIconEditor,
  openZaicodeSaipenView,
  openZaicodeSettings,
  openZaicodeWorkspaceView,
} from "./zaicodeActions.js";
import {
  ZAICODE_HOTKEY_ACTIONS,
  runZaicodeHotkeyAction,
  zaicodeHotkeyLabel,
} from "./zaicodeHotkeys.js";
import { ZAICODE_INTERFACE_LEVELS } from "./zaicodeInterfaceLevels.js";
import { useZaicodeInterfaceLevelState } from "./zaicodeInterfaceLevelStore.js";
import { useZaicodeWorkspaceTab } from "./zaicodeScheduler.js";

/**
 * T-802: whatever an interface level or the operator hides from the bars is
 * still found by name in the command center (Ctrl+K): every app hotkey action,
 * every ZAICODE view and settings page, and the levels themselves. They answer
 * a search only; the list that opens without one stays as short as it was.
 */

/** Already in the list under their own name, or meaningless from a dialog (help for what is under the pointer). */
const NOT_LISTED: ReadonlySet<string> = new Set([
  "ui.settings",
  "ui.help",
  "ui.helpContext",
  "app.exit",
]);

const SETTINGS_PAGES: readonly SettingsSectionId[] = [
  "zaicode",
  "zaicodeLayout",
  "zaicodeSidebar",
  "zaicodeColors",
  "zaicodeLights",
  "zaicodeSessionText",
  "zaicodeProtrail",
  "zaicodeSounds",
  "zaicodeNotifications",
  "zaicodeTimers",
  "zaicodeEngines",
  "zaicodeRouter",
  "zaicodeWorkers",
  "zaicodeStorage",
];

function command(
  id: string,
  titleId: string,
  icon: QuickPickCommandIcon,
  keywords: string[],
  run: () => void,
  shortcut?: string,
): QuickPickCommand {
  return {
    id: `zaicode.${id}`,
    sectionId: "app",
    titleId,
    icon,
    keywords: ["zaicode", ...keywords],
    searchOnly: true,
    run,
    ...(shortcut ? { shortcut } : {}),
  };
}

export function zaicodeQuickPickCommands(): QuickPickCommand[] {
  if (!isZaicodeProductMode()) return [];
  const levels = useZaicodeInterfaceLevelState.getState;
  const workspace = (tab: "agents" | "scheduler") => {
    useZaicodeWorkspaceTab.getState().setTab(tab);
    openZaicodeWorkspaceView();
  };
  return [
    ...ZAICODE_INTERFACE_LEVELS.map((level) =>
      command(
        `interface.${level}`,
        `quickPick.command.interface.${level}`,
        "settings",
        ["interface", "level", "layout", level],
        () => {
          if (levels().level !== level) levels().apply(level);
        },
      ),
    ),
    command(
      "interface.restore",
      "quickPick.command.interface.restore",
      "settings",
      ["interface", "undo", "restore"],
      () => levels().restore(),
    ),
    command(
      "view.workspace",
      "zaicode.layout.nav.zaicode.label",
      "sidebarOpen",
      ["agents", "queue"],
      () => workspace("agents"),
    ),
    command(
      "view.scheduler",
      "zaicode.layout.nav.scheduler.label",
      "sidebarOpen",
      ["automation", "schedule"],
      () => workspace("scheduler"),
    ),
    command(
      "view.director",
      "zaicode.layout.nav.aiDirector.label",
      "sidebarOpen",
      ["director", "audit"],
      () => void openAIDirectorView(),
    ),
    command(
      "view.saipen",
      "zaicode.saipenCompact.openStateAria",
      "book",
      ["saipen", "board", "log", "state"],
      () => void openZaicodeSaipenView(),
    ),
    command(
      "view.icons",
      "zaicode.appearanceMenu.icons",
      "settings",
      ["icons", "appearance"],
      () => void openZaicodeIconEditor(),
    ),
    ...ZAICODE_HOTKEY_ACTIONS.filter(
      (action) => action.scope === "app" && !NOT_LISTED.has(action.id),
    ).map((action) =>
      command(
        `action.${action.id}`,
        action.labelId,
        "settings",
        [action.group.toLowerCase()],
        () => void runZaicodeHotkeyAction(action.id),
        zaicodeHotkeyLabel(action.id) || undefined,
      ),
    ),
    ...SETTINGS_PAGES.map((page) =>
      command(
        `settings.${page}`,
        `settings.${page}.title`,
        "settings",
        ["settings", "preferences"],
        () => void openZaicodeSettings(page),
      ),
    ),
  ];
}
