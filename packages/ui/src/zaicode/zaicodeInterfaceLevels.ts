/**
 * T-802: the three ready-made amounts of interface. Simple is what a new
 * installation starts with, Advanced adds the automation, SAIPEN and routing
 * controls, Expert draws everything there is.
 *
 * A level is data: for each stored settings family the presentation fields it
 * sets, nothing else. It never names an operational setting (retries, routing,
 * schedules, quality policy, ...), so choosing one cannot change what running
 * work does. Everything a level leaves out of sight stays one click away: in a
 * group's menu, in the ⋯ menus, in the command center or in Settings.
 *
 * Pure and without imports on purpose: the settings snapshot reads it while the
 * first modules load, before any store exists.
 */

export const ZAICODE_INTERFACE_LEVELS = ["simple", "advanced", "expert"] as const;
export type ZaicodeInterfaceLevel = (typeof ZAICODE_INTERFACE_LEVELS)[number];

export const ZAICODE_INTERFACE_LEVEL_KEY = "zaicode-interface-level-v1";

/** The settings families a level writes, named by what the operator sees. */
export const ZAICODE_INTERFACE_AREAS = {
  bars: "zaicode-layout-v1",
  sidebar: "zaicode-sidebar-prefs-v1",
  composer: "zaicode-composer-prefs-v1",
  panels: "zaicode-ui-prefs-v1",
} as const;
export type ZaicodeInterfaceArea = keyof typeof ZAICODE_INTERFACE_AREAS;
export const ZAICODE_INTERFACE_AREA_IDS = Object.keys(
  ZAICODE_INTERFACE_AREAS,
) as ZaicodeInterfaceArea[];

/** Field name -> value; in a saved "previous" state `null` means the field was not stored at all. */
export type ZaicodeInterfaceFields = Record<string, unknown>;
export type ZaicodeInterfacePatch = Record<ZaicodeInterfaceArea, ZaicodeInterfaceFields>;

interface BarEntry {
  id: string;
  visible: boolean;
  group?: string;
  mode?: "inline";
  when?: "relevant";
}

const on = (...ids: string[]): BarEntry[] => ids.map((id) => ({ id, visible: true }));
const off = (...ids: string[]): BarEntry[] => ids.map((id) => ({ id, visible: false }));
const group = (name: string, ids: string[], mode?: "inline"): BarEntry[] => [
  { id: `group:${name}`, visible: true, ...(mode ? { mode } : {}) },
  ...ids.map((id) => ({ id, visible: true, group: name })),
];

const SIMPLE: ZaicodeInterfacePatch = {
  bars: {
    headerTools: [
      ...on("search"),
      ...group("more", [
        "menu",
        "back",
        "forward",
        "focusCycle",
        "usage",
        "timers",
        "dispatch",
        "help",
      ]),
      ...on("meter"),
      ...off("home", "cycleArrows", "newTask", "mute", "palette", "workers", "settings"),
    ],
    navItems: [
      ...on("newTask"),
      ...group(
        "more",
        ["saihome", "zaicode", "scheduler", "aiDirector", "workers", "plugins"],
        "inline",
      ),
      ...off("search", "timers", "help", "settings"),
    ],
    footerTools: [
      ...on("settings"),
      ...group("effects", ["palette", "mute", "problip", "protrail"]),
      ...off("home", "focusCycle", "timers", "help", "workers", "dispatch", "usage"),
    ],
    titleTools: [
      { id: "saimail", visible: true, when: "relevant" },
      ...group("more", ["limits", "resets", "clock", "editor"]),
      ...on("terminal"),
    ],
    footerProfile: "full",
  },
  sidebar: {
    navOpen: true,
    slots: false,
    showAuditMarks: false,
    automationView: "summary",
    engineView: "summary",
    projectToolsView: "menu",
  },
  composer: {
    compact: true,
    showSlot: false,
    compactPhase: true,
    compactNext: false,
    compactShell: true,
    showContextSize: false,
    showThinkingLevel: false,
    showModeSwitch: false,
    showSaipenOffer: false,
    showNightHunt: false,
  },
  panels: {
    actionView: "compact",
    showNewHandoffAction: false,
    showGoalCcAllAction: false,
    saipenStatusView: "collapsed",
    saipenPanelLevel: "summary",
    transcriptFilterView: "menu",
    queueView: "summary",
  },
};

const ADVANCED: ZaicodeInterfacePatch = {
  bars: {
    headerTools: [
      ...on("usage", "back", "forward", "focusCycle", "menu", "search", "dispatch"),
      ...group("more", ["home", "timers", "workers", "help"]),
      ...on("meter"),
      ...off("cycleArrows", "newTask", "mute", "palette", "settings"),
    ],
    navItems: [
      ...on("saihome", "newTask", "zaicode", "scheduler", "aiDirector"),
      ...group("more", ["workers", "plugins", "timers", "help"], "inline"),
      ...off("search", "settings"),
    ],
    footerTools: [
      ...on("problip", "protrail", "palette", "settings"),
      ...off("home", "focusCycle", "timers", "help", "mute", "workers", "dispatch", "usage"),
    ],
    titleTools: on("clock", "resets", "limits", "saimail", "terminal", "editor"),
    footerProfile: "full",
  },
  sidebar: {
    navOpen: true,
    slots: true,
    showAuditMarks: true,
    automationView: "full",
    engineView: "full",
    projectToolsView: "row",
  },
  composer: {
    compact: true,
    showSlot: true,
    compactPhase: true,
    compactNext: false,
    compactShell: true,
    showContextSize: true,
    showThinkingLevel: true,
    showModeSwitch: true,
    showSaipenOffer: true,
    showNightHunt: true,
  },
  panels: {
    actionView: "compact",
    showNewHandoffAction: true,
    showGoalCcAllAction: true,
    saipenStatusView: "compact",
    saipenPanelLevel: "operational",
    transcriptFilterView: "auto",
    queueView: "list",
  },
};

const EXPERT: ZaicodeInterfacePatch = {
  bars: {
    headerTools: on(
      "usage",
      "home",
      "back",
      "forward",
      "focusCycle",
      "cycleArrows",
      "menu",
      "search",
      "newTask",
      "timers",
      "help",
      "mute",
      "palette",
      "workers",
      "dispatch",
      "settings",
      "meter",
    ),
    navItems: on(
      "saihome",
      "newTask",
      "zaicode",
      "scheduler",
      "aiDirector",
      "search",
      "plugins",
      "timers",
      "help",
      "workers",
      "settings",
    ),
    footerTools: on(
      "problip",
      "protrail",
      "home",
      "focusCycle",
      "timers",
      "help",
      "mute",
      "palette",
      "workers",
      "dispatch",
      "settings",
      "usage",
    ),
    titleTools: on("clock", "resets", "limits", "saimail", "terminal", "editor"),
    footerProfile: "avatar",
  },
  sidebar: {
    navOpen: true,
    slots: true,
    showAuditMarks: true,
    automationView: "full",
    engineView: "full",
    projectToolsView: "row",
  },
  composer: {
    compact: false,
    showSlot: true,
    compactPhase: true,
    compactNext: true,
    compactShell: true,
    showContextSize: true,
    showThinkingLevel: true,
    showModeSwitch: true,
    showSaipenOffer: true,
    showNightHunt: true,
  },
  panels: {
    actionView: "full",
    showNewHandoffAction: true,
    showGoalCcAllAction: true,
    saipenStatusView: "compact",
    saipenPanelLevel: "technical",
    transcriptFilterView: "auto",
    queueView: "list",
  },
};

export const ZAICODE_INTERFACE_LEVEL_PATCHES: Readonly<
  Record<ZaicodeInterfaceLevel, ZaicodeInterfacePatch>
> = {
  simple: SIMPLE,
  advanced: ADVANCED,
  expert: EXPERT,
};

export interface ZaicodeInterfaceLevelState {
  /** The level chosen last; null = an arrangement of the operator's own (every older installation). */
  level: ZaicodeInterfaceLevel | null;
  /** What the last choice replaced: only the fields a level writes, so going back never undoes anything else. */
  previous: { level: ZaicodeInterfaceLevel | null; fields: ZaicodeInterfacePatch } | null;
}

export function isZaicodeInterfaceLevel(value: unknown): value is ZaicodeInterfaceLevel {
  return ZAICODE_INTERFACE_LEVELS.includes(value as ZaicodeInterfaceLevel);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Reads a stored family; anything that is not a JSON object counts as empty. */
export function parseZaicodeInterfaceFields(raw: string | null): Record<string, unknown> {
  try {
    return record(JSON.parse(raw ?? "null"));
  } catch {
    return {};
  }
}

/** Every field any level writes, per area: the only names a saved "previous" state may carry. */
export const ZAICODE_INTERFACE_FIELDS: Readonly<Record<ZaicodeInterfaceArea, readonly string[]>> = {
  bars: Object.keys(SIMPLE.bars),
  sidebar: Object.keys(SIMPLE.sidebar),
  composer: Object.keys(SIMPLE.composer),
  panels: Object.keys(SIMPLE.panels),
};

/** The level fields of a stored family as they are now; `null` = not stored. */
export function captureZaicodeInterfaceFields(
  area: ZaicodeInterfaceArea,
  stored: Record<string, unknown>,
): ZaicodeInterfaceFields {
  return Object.fromEntries(
    ZAICODE_INTERFACE_FIELDS[area].map((field) => [field, stored[field] ?? null]),
  );
}

/** A stored family with `fields` put over it: every other field stays exactly as it was. */
export function mergeZaicodeInterfaceFields(
  stored: Record<string, unknown>,
  fields: ZaicodeInterfaceFields,
): Record<string, unknown> {
  const next = { ...stored };
  for (const [field, value] of Object.entries(fields)) {
    if (value === null || value === undefined) delete next[field];
    else next[field] = value;
  }
  return next;
}

export function normalizeZaicodeInterfaceLevelState(value: unknown): ZaicodeInterfaceLevelState {
  const raw = record(value);
  const previous = record(raw.previous);
  const stored = record(previous.fields);
  const fields = Object.fromEntries(
    ZAICODE_INTERFACE_AREA_IDS.map((area) => [
      area,
      captureZaicodeInterfaceFields(area, record(stored[area])),
    ]),
  ) as ZaicodeInterfacePatch;
  return {
    level: isZaicodeInterfaceLevel(raw.level) ? raw.level : null,
    previous: raw.previous
      ? { level: isZaicodeInterfaceLevel(previous.level) ? previous.level : null, fields }
      : null,
  };
}

/**
 * A brand-new installation starts Simple. New means that this window's storage
 * has never held a ZAICODE (or upstream) setting: an existing installation,
 * however old, keeps the interface it has. `defaults` are the settings the
 * build ships, so everything a level does not name stays the release default.
 * Returns whether anything was written.
 */
export function seedZaicodeInterfaceLevel(
  storage: Pick<Storage, "length" | "key" | "getItem" | "setItem">,
  defaults: Readonly<Record<string, string>>,
): boolean {
  if (typeof storage.key !== "function") return false;
  for (let index = 0; index < storage.length; index += 1) {
    if (/^(?:zaicode|zcode)/i.test(storage.key(index) ?? "")) return false;
  }
  for (const area of ZAICODE_INTERFACE_AREA_IDS) {
    const key = ZAICODE_INTERFACE_AREAS[area];
    const shipped = parseZaicodeInterfaceFields(defaults[key] ?? null);
    storage.setItem(key, JSON.stringify(mergeZaicodeInterfaceFields(shipped, SIMPLE[area])));
  }
  storage.setItem(
    ZAICODE_INTERFACE_LEVEL_KEY,
    JSON.stringify({ level: "simple", previous: null } satisfies ZaicodeInterfaceLevelState),
  );
  return true;
}
