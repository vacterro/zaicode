import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { zaicodeRightClickPastes } from "../src/prompt-editor/useZaicodeRightClickPaste.js";

// T-826: a right click in the message box pastes; the menu stays for selected text, for
// Shift and for the controls that have a right click of their own.

type Fake = { own?: boolean; inside: boolean };
const shell = { contains: (node: unknown) => Boolean((node as Fake | null)?.inside) };
const target = (own = false, inside = true) =>
  ({ own, inside, closest: () => (own ? {} : null) }) as unknown as EventTarget;
const click = (
  over: Partial<{ defaultPrevented: boolean; shiftKey: boolean; target: EventTarget | null }> = {},
) => ({
  defaultPrevented: false,
  shiftKey: false,
  target: target(),
  ...over,
});
const selection = (isCollapsed: boolean, inside: boolean) =>
  ({ isCollapsed, anchorNode: { inside } }) as unknown as Selection;

test("text and empty space paste", () => {
  assert.equal(zaicodeRightClickPastes(click(), shell, null), true);
  assert.equal(zaicodeRightClickPastes(click(), shell, selection(true, true)), true);
  assert.equal(
    zaicodeRightClickPastes(click(), shell, selection(false, false)),
    true,
    "a selection in the chat is not this box's",
  );
});

test("the usual menu stays where it is needed", () => {
  assert.equal(
    zaicodeRightClickPastes(click(), shell, selection(false, true)),
    false,
    "selected text: Copy and Cut",
  );
  assert.equal(zaicodeRightClickPastes(click({ shiftKey: true }), shell, null), false);
  assert.equal(zaicodeRightClickPastes(click({ defaultPrevented: true }), shell, null), false);
  assert.equal(
    zaicodeRightClickPastes(click({ target: target(true) }), shell, null),
    false,
    "a button",
  );
  assert.equal(
    zaicodeRightClickPastes(click({ target: target(false, false) }), shell, null),
    false,
    "a menu portalled out of the box",
  );
  assert.equal(zaicodeRightClickPastes(click({ target: null }), shell, null), false);
});

test("it is the browser's own paste, asked for by an application window only", () => {
  const read = (path: string) =>
    readFileSync(join(import.meta.dirname, "../..", path), "utf8").replace(/\r\n/g, "\n");
  const main = read("desktop/src/main/desktopMainIpcPlatform.ts");
  assert.match(
    main,
    /PlatformChannels\.PasteIntoFocused, \(event\) => \{\s+if \(!BrowserWindow\.fromWebContents\(event\.sender\)\) throw[^\n]+\n\s+event\.sender\.paste\(\);/,
  );
  assert.match(
    read("desktop/src/preload/index.ts"),
    /pasteIntoFocused: \(\): Promise<void> => ipcRenderer\.invoke\(PlatformChannels\.PasteIntoFocused\)/,
  );
  const hook = read("ui/src/prompt-editor/useZaicodeRightClickPaste.ts");
  assert.match(
    hook,
    /return wanted && pasteIntoFocused \? onContextMenu : undefined;/,
    "a host without it keeps its menu",
  );
});
