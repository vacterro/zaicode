/**
 * The buttons and lines an operator can place: their stable ids, built-in names
 * and defaults (split from zaicodeLayoutPrefs.ts by T-802). Ids are stored in
 * the layout, in presets and in exported files: never rename one.
 */

import type { ZaicodeIconSlot } from "./zaicodeIconSlots.js";

export type ZaicodeHeaderToolId =
  | "usage"
  | "home"
  | "back"
  | "forward"
  | "focusCycle"
  | "cycleArrows"
  | "menu"
  | "search"
  | "newTask"
  | "timers"
  | "help"
  | "mute"
  | "palette"
  | "workers"
  | "dispatch"
  | "settings"
  | "meter";

/** SRC-062: the footer row next to the profile (the profile itself can shrink to its avatar). */
export type ZaicodeFooterToolId =
  | "usage"
  | "problip"
  | "protrail"
  | "home"
  | "focusCycle"
  | "timers"
  | "help"
  | "mute"
  | "palette"
  | "workers"
  | "dispatch"
  | "settings";

export type ZaicodeNavItemId =
  | "saihome"
  | "newTask"
  | "zaicode"
  | "scheduler"
  | "aiDirector"
  | "search"
  | "plugins"
  | "timers"
  | "help"
  | "workers"
  | "settings";

/**
 * T-802: the ZAICODE widgets of the title bar, right of the session title. The
 * terminal and "open in editor" buttons belong to the same row, so they are in
 * the same list; the side pane toggle and the window buttons are not: they are
 * the only way back to what they open.
 */
export type ZaicodeTitleToolId = "clock" | "resets" | "limits" | "saimail" | "terminal" | "editor";

export interface ZaicodeLayoutItemDef<T extends string> {
  id: T;
  label: string;
  hint: string;
  labelId: string;
  hintId: string;
  visible: boolean;
}

export const ZAICODE_HEADER_TOOLS: readonly ZaicodeLayoutItemDef<ZaicodeHeaderToolId>[] = [
  {
    id: "usage",
    label: "Usage",
    hint: "9router analytics: all clients. Right-click or Ctrl+Alt+B: sidebar",
    labelId: "zaicode.layout.tool.usage.label",
    hintId: "zaicode.layout.tool.usage.hint",
    visible: true,
  },
  {
    id: "home",
    label: "SAIHOME",
    hint: "The operator home: clock, limits, projects, agents, statistics (Alt+H)",
    labelId: "zaicode.layout.tool.saihome.label",
    hintId: "zaicode.layout.tool.saihome.hint",
    visible: false,
  },
  {
    id: "back",
    label: "Back",
    hint: "Previous place in the session history",
    labelId: "zaicode.layout.tool.back.label",
    hintId: "zaicode.layout.tool.back.hint",
    visible: true,
  },
  {
    id: "forward",
    label: "Forward",
    hint: "Next place in the session history",
    labelId: "zaicode.layout.tool.forward.label",
    hintId: "zaicode.layout.tool.forward.hint",
    visible: true,
  },
  {
    id: "focusCycle",
    label: "Focus next session",
    hint: "Click: next working / waiting session, round the ring. Right-click: back",
    labelId: "zaicode.layout.tool.focusCycle.label",
    hintId: "zaicode.layout.tool.focusCycle.hint",
    visible: true,
  },
  {
    id: "cycleArrows",
    label: "Session arrows ‹ ›",
    hint: "The same ring as two arrow buttons",
    labelId: "zaicode.layout.tool.cycleArrows.label",
    hintId: "zaicode.layout.tool.cycleArrows.hint",
    visible: false,
  },
  {
    id: "menu",
    label: "Menu toggle",
    hint: "Shows / hides the sidebar menu block (New task, ZAICODE, …)",
    labelId: "zaicode.layout.tool.menu.label",
    hintId: "zaicode.layout.tool.menu.hint",
    visible: true,
  },
  {
    id: "search",
    label: "Search",
    hint: "Command center: find sessions, files and commands (Ctrl+K)",
    labelId: "zaicode.layout.tool.search.label",
    hintId: "zaicode.layout.tool.search.hint",
    visible: true,
  },
  {
    id: "newTask",
    label: "New task",
    hint: "Starts a new session (Ctrl+N)",
    labelId: "zaicode.layout.tool.newTask.label",
    hintId: "zaicode.layout.tool.newTask.hint",
    visible: false,
  },
  {
    id: "timers",
    label: "Timers",
    hint: "Alarms, interval reminders, Temp Timer, productivity, calendar",
    labelId: "zaicode.layout.tool.timers.label",
    hintId: "zaicode.layout.tool.timers.hint",
    visible: false,
  },
  {
    id: "help",
    label: "Help",
    hint: "What every ZAICODE control does (F1)",
    labelId: "zaicode.layout.tool.help.label",
    hintId: "zaicode.layout.tool.help.hint",
    visible: false,
  },
  {
    id: "mute",
    label: "Mute sounds",
    hint: "Master mute of every ZAICODE sound",
    labelId: "zaicode.layout.tool.mute.label",
    hintId: "zaicode.layout.tool.mute.hint",
    visible: false,
  },
  // SRC-051: the palette (theme) menu one click away, not buried in the footer account dropdown.
  {
    id: "palette",
    label: "Theme",
    hint: "Switch the ZAICODE palette right here",
    labelId: "zaicode.layout.tool.palette.label",
    hintId: "zaicode.layout.tool.palette.hint",
    visible: true,
  },
  {
    id: "workers",
    label: "WORKERS",
    hint: "Shows / hides the WORKERS panel (subscription CLIs docked under the chat)",
    labelId: "zaicode.layout.tool.workers.label",
    hintId: "zaicode.layout.tool.workers.hint",
    visible: false,
  },
  {
    id: "dispatch",
    label: "Dispatch",
    hint: "Opens a terminal or a vendor CLI in any project, each as its own instance",
    labelId: "zaicode.layout.tool.dispatch.label",
    hintId: "zaicode.layout.tool.dispatch.hint",
    visible: true,
  },
  {
    id: "settings",
    label: "Settings",
    hint: "Opens Settings",
    labelId: "zaicode.layout.tool.settings.label",
    hintId: "zaicode.layout.tool.settings.hint",
    visible: false,
  },
  {
    id: "meter",
    label: "Working meter",
    hint: "How many sessions work now, one readiness cell each; click a cell to open it",
    labelId: "zaicode.layout.tool.meter.label",
    hintId: "zaicode.layout.tool.meter.hint",
    visible: true,
  },
];

export const ZAICODE_FOOTER_TOOLS: readonly ZaicodeLayoutItemDef<ZaicodeFooterToolId>[] = [
  {
    id: "problip",
    label: "Problip",
    hint: "Problip on / off and today's count. Right-click: Ambience",
    labelId: "zaicode.layout.tool.problip.label",
    hintId: "zaicode.layout.tool.problip.hint",
    visible: true,
  },
  {
    id: "protrail",
    label: "ProTrail",
    hint: "Cursor trail and click effects on / off. Right-click: ProTrail settings",
    labelId: "zaicode.layout.tool.protrail.label",
    hintId: "zaicode.layout.tool.protrail.hint",
    visible: true,
  },
  {
    id: "home",
    label: "SAIHOME",
    hint: "The operator home: clock, limits, projects, agents, statistics",
    labelId: "zaicode.layout.tool.saihome.label",
    hintId: "zaicode.layout.tool.saihome.hintShort",
    visible: false,
  },
  {
    id: "focusCycle",
    label: "Focus next session",
    hint: "Click: next working / waiting session. Right-click: back",
    labelId: "zaicode.layout.tool.focusCycle.label",
    hintId: "zaicode.layout.tool.focusCycle.hintShort",
    visible: false,
  },
  {
    id: "timers",
    label: "Timers",
    hint: "Alarms, interval reminders, Temp Timer, productivity, calendar",
    labelId: "zaicode.layout.tool.timers.label",
    hintId: "zaicode.layout.tool.timers.hint",
    visible: false,
  },
  {
    id: "help",
    label: "Help",
    hint: "What every ZAICODE control does (F1)",
    labelId: "zaicode.layout.tool.help.label",
    hintId: "zaicode.layout.tool.help.hint",
    visible: false,
  },
  {
    id: "mute",
    label: "Mute sounds",
    hint: "Master mute of every ZAICODE sound",
    labelId: "zaicode.layout.tool.mute.label",
    hintId: "zaicode.layout.tool.mute.hint",
    visible: false,
  },
  {
    id: "palette",
    label: "Theme",
    hint: "Switch the ZAICODE palette",
    labelId: "zaicode.layout.tool.palette.label",
    hintId: "zaicode.layout.tool.palette.hintShort",
    visible: false,
  },
  {
    id: "workers",
    label: "WORKERS",
    hint: "Shows / hides the WORKERS panel",
    labelId: "zaicode.layout.tool.workers.label",
    hintId: "zaicode.layout.tool.workers.hintShort",
    visible: false,
  },
  {
    id: "dispatch",
    label: "Dispatch",
    hint: "Opens a terminal or a vendor CLI in any project",
    labelId: "zaicode.layout.tool.dispatch.label",
    hintId: "zaicode.layout.tool.dispatch.hintShort",
    visible: false,
  },
  {
    id: "settings",
    label: "Settings",
    hint: "Opens Settings (inside Settings: back to the workspace)",
    labelId: "zaicode.layout.tool.settings.label",
    hintId: "zaicode.layout.tool.settings.hintFooter",
    visible: true,
  },
  {
    id: "usage",
    label: "Usage",
    hint: "9router analytics: all clients. Right-click or Ctrl+Alt+B: sidebar",
    labelId: "zaicode.layout.tool.usage.label",
    hintId: "zaicode.layout.tool.usage.hint",
    visible: false,
  },
];

export const ZAICODE_NAV_ITEMS: readonly ZaicodeLayoutItemDef<ZaicodeNavItemId>[] = [
  // T-56: SAIHOME ("what is happening?") is its own line, first; New task ("what do I start?") stays the composer.
  {
    id: "saihome",
    label: "SAIHOME",
    hint: "The operator home: clock, limits, projects, agents, statistics",
    labelId: "zaicode.layout.tool.saihome.label",
    hintId: "zaicode.layout.tool.saihome.hintShort",
    visible: true,
  },
  {
    id: "newTask",
    label: "New task",
    hint: "Starts a new session in this project",
    labelId: "zaicode.layout.tool.newTask.label",
    hintId: "zaicode.layout.tool.newTask.hintShort",
    visible: true,
  },
  {
    id: "zaicode",
    label: "ZAICODE",
    hint: "Agents, queue and ready-made team presets",
    labelId: "zaicode.layout.nav.zaicode.label",
    hintId: "zaicode.layout.nav.zaicode.hint",
    visible: true,
  },
  // SRC-038: SCHEDULER replaces upstream's Automations page (same job -- prompts on a timer --
  // plus quota resets, sidebar sections, agents and presets, in plain words).
  {
    id: "scheduler",
    label: "SCHEDULER",
    hint: "Prompts that start by themselves: times, intervals, quota resets",
    labelId: "zaicode.layout.nav.scheduler.label",
    hintId: "zaicode.layout.nav.scheduler.hint",
    visible: true,
  },
  {
    id: "aiDirector",
    label: "AI DIRECTOR",
    hint: "Independent quality auditor and autonomous night-shift supervisor",
    labelId: "zaicode.layout.nav.aiDirector.label",
    hintId: "zaicode.layout.nav.aiDirector.hint",
    visible: true,
  },
  {
    id: "search",
    label: "Search",
    hint: "Command center (also an icon in the header)",
    labelId: "zaicode.layout.tool.search.label",
    hintId: "zaicode.layout.tool.search.hintShort",
    visible: false,
  },
  {
    id: "plugins",
    label: "Plugin Marketplace",
    hint: "Browse and install plugins",
    labelId: "zaicode.layout.nav.plugins.label",
    hintId: "zaicode.layout.nav.plugins.hint",
    visible: false,
  },
  {
    id: "timers",
    label: "Timers",
    hint: "Alarms, reminders, Temp Timer, productivity, calendar",
    labelId: "zaicode.layout.tool.timers.label",
    hintId: "zaicode.layout.tool.timers.hintShort",
    visible: false,
  },
  {
    id: "help",
    label: "Help",
    hint: "What every ZAICODE control does",
    labelId: "zaicode.layout.tool.help.label",
    hintId: "zaicode.layout.tool.help.hintShort",
    visible: false,
  },
  {
    id: "workers",
    label: "WORKERS",
    hint: "Shows / hides the WORKERS panel",
    labelId: "zaicode.layout.tool.workers.label",
    hintId: "zaicode.layout.tool.workers.hintShort",
    visible: false,
  },
  {
    id: "settings",
    label: "Settings",
    hint: "Opens Settings",
    labelId: "zaicode.layout.tool.settings.label",
    hintId: "zaicode.layout.tool.settings.hint",
    visible: false,
  },
];

export const ZAICODE_TITLE_TOOLS: readonly ZaicodeLayoutItemDef<ZaicodeTitleToolId>[] = [
  {
    id: "clock",
    label: "Clock",
    hint: "Date, time and the nearest timer. Right-click: what the clock shows",
    labelId: "zaicode.layout.title.clock.label",
    hintId: "zaicode.layout.title.clock.hint",
    visible: true,
  },
  {
    id: "resets",
    label: "Next quota reset",
    hint: "The nearest subscription reset; hover lists every coming one",
    labelId: "zaicode.layout.title.resets.label",
    hintId: "zaicode.layout.title.resets.hint",
    visible: true,
  },
  {
    id: "limits",
    label: "AI limits",
    hint: "One reading per engine; hover for the breakdown. Right-click: which engines and how",
    labelId: "zaicode.layout.title.limits.label",
    hintId: "zaicode.layout.title.limits.hint",
    visible: true,
  },
  {
    id: "saimail",
    label: "SAIMAIL",
    hint: "Unread mail of this project. Right-click: SAIMAIL options",
    labelId: "zaicode.layout.title.saimail.label",
    hintId: "zaicode.layout.title.saimail.hint",
    visible: true,
  },
  {
    id: "terminal",
    label: "Terminal",
    hint: "Shows / hides the terminal of this project",
    labelId: "zaicode.layout.title.terminal.label",
    hintId: "zaicode.layout.title.terminal.hint",
    visible: true,
  },
  {
    id: "editor",
    label: "Open in editor",
    hint: "Opens the project folder in your editor or file manager",
    labelId: "zaicode.layout.title.editor.label",
    hintId: "zaicode.layout.title.editor.hint",
    visible: true,
  },
];

/** The bars an operator can arrange. */
export type ZaicodeLayoutBarId = "header" | "nav" | "footer" | "title";

/**
 * T-802: groups with a translated name of their own. A group the operator
 * makes from one of these follows the interface language; any other group
 * carries the name they typed.
 */
export const ZAICODE_LAYOUT_BUILTIN_GROUPS = {
  more: { labelId: "zaicode.layout.group.more", icon: "group.more" },
  navigation: { labelId: "zaicode.layout.group.navigation", icon: "group.navigation" },
  automation: { labelId: "zaicode.layout.group.automation", icon: "group.automation" },
  director: { labelId: "zaicode.layout.group.director", icon: "nav.aiDirector" },
  saipen: { labelId: "zaicode.layout.group.saipen", icon: "group.saipen" },
  queue: { labelId: "zaicode.layout.group.queue", icon: "group.queue" },
  routing: { labelId: "zaicode.layout.group.routing", icon: "pool.router" },
  statistics: { labelId: "zaicode.layout.group.statistics", icon: "tool.usage" },
  workspace: { labelId: "zaicode.layout.group.workspace", icon: "group.workspace" },
  appearance: { labelId: "zaicode.layout.group.appearance", icon: "tool.palette" },
  diagnostics: { labelId: "zaicode.layout.group.diagnostics", icon: "group.diagnostics" },
  effects: { labelId: "zaicode.layout.group.effects", icon: "group.effects" },
} as const satisfies Readonly<Record<string, { labelId: string; icon: ZaicodeIconSlot }>>;

export type ZaicodeLayoutBuiltinGroupId = keyof typeof ZAICODE_LAYOUT_BUILTIN_GROUPS;

export const ZAICODE_LAYOUT_BUILTIN_GROUP_IDS = Object.keys(
  ZAICODE_LAYOUT_BUILTIN_GROUPS,
) as ZaicodeLayoutBuiltinGroupId[];

/** Icons offered for a group, beside the operator's own emoji or picture (Settings -> Icons). */
export const ZAICODE_LAYOUT_GROUP_ICONS = [
  "group.more",
  "group.navigation",
  "group.automation",
  "group.saipen",
  "group.queue",
  "group.workspace",
  "group.diagnostics",
  "group.effects",
  "nav.aiDirector",
  "pool.router",
  "tool.usage",
  "tool.palette",
  "profile.star",
  "profile.zap",
  "profile.wrench",
  "profile.rocket",
] as const satisfies readonly ZaicodeIconSlot[];

/**
 * Tools that have a state worth showing: "while relevant" puts them on the bar
 * only while that state is on (sounds muted, the WORKERS dock open, an alarm
 * armed, unread mail, ...). For any other tool the condition is not offered.
 */
export const ZAICODE_LAYOUT_RELEVANT_IDS: ReadonlySet<string> = new Set([
  "usage",
  "timers",
  "mute",
  "workers",
  "problip",
  "protrail",
  "saimail",
]);

/** Tools whose face is not one icon: "text" and "icon + text" would say nothing about them. */
export const ZAICODE_LAYOUT_FIXED_FACE_IDS: ReadonlySet<string> = new Set([
  "cycleArrows",
  "meter",
  "clock",
  "resets",
  "limits",
]);

/** Drawn by their own corner of the title bar, so a group cannot hold them. */
export const ZAICODE_LAYOUT_UNGROUPED_IDS: ReadonlySet<string> = new Set(["meter"]);

/** The hotkey each tool answers to (Settings -> Shortcuts), for the "Shortcut..." line of its menu. */
export const ZAICODE_LAYOUT_HOTKEYS: Readonly<Record<string, string>> = {
  usage: "ui.usageSidebar",
  home: "ui.home",
  saihome: "ui.home",
  focusCycle: "session.next",
  cycleArrows: "session.next",
  timers: "timers.open",
  help: "ui.help",
  mute: "sounds.mute",
  workers: "ui.workers",
  dispatch: "ui.dispatch",
  settings: "ui.settings",
  menu: "ui.menu",
};
