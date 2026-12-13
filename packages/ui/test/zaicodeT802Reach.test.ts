import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { QueueState } from "@zcode/shared/zcode-protocol-v4";

/**
 * T-802: folding is not losing. Whatever a level leaves off the screen answers by name
 * in the command center, and a folded queue still says that it is held, and why.
 */

(globalThis as { __ZAICODE_PRODUCT_MODE__?: boolean }).__ZAICODE_PRODUCT_MODE__ = true;
const stored = new Map<string, string>([["zaicode-ui-prefs-v1", '{"queueView":"summary"}']]);
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() {
    return stored.size;
  },
  key: (index: number) => [...stored.keys()][index] ?? null,
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
};
const { enUS } = await import("../src/i18n/locales/en-US.js").then((module) => ({
  enUS: Object.values(module).find(
    (value) => value && typeof value === "object" && "chat.queue.summary.count" in value,
  ) as Record<string, string>,
}));
const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { ConversationQueuePanel } = await import("../src/v4/ConversationQueuePanel.js");
const { zaicodeQuickPickCommands } = await import("../src/zaicode/zaicodeQuickPickCommands.js");
const { ZAICODE_HOTKEY_ACTIONS } = await import("../src/zaicode/zaicodeHotkeys.js");
const { ZAICODE_INTERFACE_LEVELS, ZAICODE_INTERFACE_LEVEL_PATCHES } =
  await import("../src/zaicode/zaicodeInterfaceLevels.js");
const { ZAICODE_LAYOUT_HOTKEYS } = await import("../src/zaicode/zaicodeLayoutDefs.js");

const commands = zaicodeQuickPickCommands();
const ids = new Set(commands.map((command) => command.id));

test("T802-R1: the command center knows every app action, once, under a translated name", () => {
  assert.equal(ids.size, commands.length, "no command twice");
  for (const command of commands) {
    assert.ok(enUS[command.titleId], `${command.id}: ${command.titleId}`);
    assert.equal(command.searchOnly, true, "the list without a search stays short");
  }
  const missing = ZAICODE_HOTKEY_ACTIONS.filter(
    (action) => action.scope === "app" && !ids.has(`zaicode.action.${action.id}`),
  ).map((action) => action.id);
  // Settings and help are in the list under their own names already; the app's exit is not a search result.
  assert.deepEqual(missing.sort(), ["app.exit", "ui.help", "ui.helpContext", "ui.settings"]);
});

test("T802-R2: a tool no bar of a level shows is still found by name", () => {
  // Found under another name than its own hotkey action.
  const elsewhere: Record<string, string> = {
    newTask: "the list's first command",
    search: "the command center itself",
    palette: "zaicode.settings.zaicodeColors",
    protrail: "zaicode.settings.zaicodeProtrail",
    problip: "zaicode.settings.zaicodeSounds",
    settings: "the list's own command",
    help: "the list's own command",
  };
  for (const level of ZAICODE_INTERFACE_LEVELS) {
    const shown = new Set<string>();
    const hidden = new Set<string>();
    for (const list of Object.values(ZAICODE_INTERFACE_LEVEL_PATCHES[level].bars)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list as { id: string; visible: boolean }[])
        (entry.visible ? shown : hidden).add(entry.id);
    }
    for (const id of hidden) {
      if (shown.has(id)) continue;
      const reach = elsewhere[id] ?? `zaicode.action.${ZAICODE_LAYOUT_HOTKEYS[id]}`;
      assert.ok(
        ids.has(reach) || (!reach.startsWith("zaicode.") && reach.length > 0),
        `${level}: ${id} -> ${reach}`,
      );
    }
  }
});

const queue = (patch: Partial<QueueState> = {}) =>
  ({
    autoDrain: true,
    items: ["first waiting message", "second waiting message"].map((text, index) => ({
      queueItemId: `q${index}`,
      text,
      attachments: [],
      kind: "sendText",
      delivery: { requested: "queue", admitted: "queue" },
      dispatch: { state: "queued" },
      order: { admissionSeq: index, queuePosition: index },
    })),
    ...patch,
  }) as unknown as QueueState;
const draw = (props: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider as never,
      { initialLocale: "en-US" } as never,
      createElement(
        TooltipProvider,
        null,
        createElement(ConversationQueuePanel as never, { onResume() {}, ...props } as never),
      ),
    ),
  );

test("T802-R3: a folded queue says how much waits and what is first, and draws no rows", () => {
  const html = draw({ queue: queue() });
  assert.match(html, /data-testid="zaicode-queue-summary"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /first waiting message/);
  assert.doesNotMatch(html, /second waiting message/);
});

test("T802-R4: a held queue shows its reason and its way out while folded", () => {
  const html = draw({
    queue: queue({
      autoDrain: false,
      pauseReason: "error",
      pauseOrigin: "system",
      pauseReasonCode: "provider_not_found",
    } as never),
  });
  assert.ok(html.includes(enUS["chat.queue.paused.modelUnavailable"]!), "the reason in words");
  assert.match(html, /aria-expanded="false"/, "and still folded");
});

test("T802-R5: a row that is being edited keeps the list open", () => {
  const html = draw({ queue: queue(), editingQueueItemId: "q1", onSaveEditItem() {} });
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /second waiting message/);
});

test("T802-R6: on a low window the navigation block gives way, not the project list", () => {
  // Expert level at 1280x720: eleven navigation rows left the project list about 45 px.
  const sidebar = readFileSync(join(import.meta.dirname, "../src/WorkspaceSidebar.tsx"), "utf8");
  const nav = readFileSync(
    join(import.meta.dirname, "../src/zaicode/ZaicodeSidebarNavBlock.tsx"),
    "utf8",
  );
  assert.match(
    sidebar,
    /zaicodeMode \? "min-h-44" : "min-h-0"/,
    "the list keeps room for a project and its sessions",
  );
  assert.match(nav, /className="flex min-h-20 w-full shrink"/, "the block may shrink");
  assert.match(
    nav,
    /overflow-y-auto \[&>\*\]:shrink-0/,
    "its rows scroll at full height instead of being squeezed",
  );
});
