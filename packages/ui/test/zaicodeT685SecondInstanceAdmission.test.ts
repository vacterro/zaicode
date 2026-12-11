import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * T-685 §7 / P01-P04: a second packaged instance's --open-workspace must open
 * a tab in the RECEIVING window, not activate an older tab in another window.
 * Without that, Project B never joins the Director roster.
 */
function source(relative: string): string {
  return readFileSync(join(import.meta.dirname, "../src", relative), "utf8");
}

test("T-685: deep-link workspace requests open in this window, not in an older one", () => {
  const effects = source("root/useRootPlatformEffects.ts");
  assert.match(
    effects,
    /openWorkspacePath\(path, \{ forceNewTab: true \}\)/,
    "the deep-link callback forces a new tab in the receiving window",
  );

  const actions = source("root/useRootWorkspaceActions.ts");
  assert.match(actions, /forceNewTab\?: boolean/, "the workspace action accepts the deep-link intent");
  assert.match(
    actions,
    /if \(!options\?\.forceNewTab\) \{\s*const result = await platform\.activateOrSetWorkspace\(path\)/,
    "cross-window activation is skipped for a second-instance request",
  );
  assert.match(actions, /addTab\(path\)/, "the receiving window still registers the project tab");

  const root = source("Root.tsx");
  assert.match(root, /forceNewTab: options\?\.forceNewTab/, "Root forwards the deep-link intent");
});

test("T-685: ordinary folder selection keeps cross-window activation", () => {
  const effects = source("root/useRootPlatformEffects.ts");
  const root = source("Root.tsx");
  assert.doesNotMatch(
    effects,
    /openWorkspacePath\(path\)(?!,)/,
    "every deep-link path names its forceNewTab intent",
  );
  assert.match(root, /openWorkspace: handleOpenWorkspace/, "the ordinary open-folder gesture is unchanged");
});
