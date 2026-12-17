import assert from "node:assert/strict";
import test from "node:test";
import {
  matchZaicodeBinding,
  ZAICODE_HOTKEY_ACTIONS,
} from "../src/zaicode/zaicodeHotkeys.js";

test("a full Exit hotkey exists in-app and globally, Alt+F4 by default (SRC-049)", () => {
  const appExit = ZAICODE_HOTKEY_ACTIONS.find((action) => action.id === "app.exit");
  assert.ok(appExit, "app.exit action registered");
  assert.equal(appExit.scope, "app");
  assert.equal(appExit.defaults[0], "Alt+F4");
  const globalExit = ZAICODE_HOTKEY_ACTIONS.find((action) => action.id === "global.exit");
  assert.ok(globalExit, "global.exit action registered");
  assert.equal(globalExit.scope, "global");
  // Alt+F4 itself must match so the dispatcher can prevent hide-to-tray.
  assert.equal(matchZaicodeBinding("Alt+F4", { key: "F4", code: "F4", ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }), true);
  assert.equal(matchZaicodeBinding("Alt+F4", { key: "F4", code: "F4", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), false);
});
