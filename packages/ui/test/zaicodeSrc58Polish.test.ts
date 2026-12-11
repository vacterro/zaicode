import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// SRC-058 polish pass. Two defects the packaged smoke could not see, because
// each hides in a branch the smoke never exercised: a named container that was
// never declared, and a sound cue that was always suppressed on the path an
// operator actually clicks.
//
// Both are invariants ACROSS two files -- the failure is precisely that the two
// sides disagree -- so they are asserted on the source, not on a mounted tree.

const srcRoot = join(import.meta.dirname, "..", "src");
const read = (relative: string): string => readFileSync(join(srcRoot, relative), "utf8");

test("the sidebar panel declares the container the action strip queries", () => {
  // A named container query only matches an ancestor that declares that name.
  // Undeclared, the rule is dead and the strip keeps its stacked fallback at
  // every sidebar width, which is what the operator reported.
  const shell = read("app-shell/WorkspaceShellLayout.tsx");
  const at = shell.indexOf('data-workspace-sidebar-panel="true"');
  assert.notEqual(at, -1, "the sidebar panel element is still present");
  const panel = shell.slice(at, shell.indexOf(">", at));
  assert.match(panel, /@container\/workspace-sidebar\b/, "the queried ancestor must declare the name");

  // Calm pass: the strip no longer switches grid columns at a named
  // breakpoint — CONTINUE ALL is full-width and the status button stacks
  // below it at every sidebar width. What must not drift is the panel
  // declaring the container name anything still queries.
  const strip = read("zaicode/ZaicodeSessionActionStrip.tsx");
  const statusButton = read("zaicode/ZaicodeAutomationStatusButton.tsx");
  assert.ok(statusButton.includes("data-zaicode-status-button"), "the strip carries the one status button");
  assert.doesNotMatch(strip, /grid-cols-\[minmax\(0,1fr\)_auto_auto\]/, "the old three-column switch is gone");
  const queries = [...strip.matchAll(/\/(\w[\w-]*)\b/g)].map((m) => m[1]);
  assert.ok(queries.every((name) => !name.includes("col-span")), "no stale column-span queries");
});

test("the project row owns its sound cue, so the generic click cannot bury it", () => {
  // App.tsx sends sidebar.project as an echo, and an echo arriving within
  // 700 ms of a direct sound is dropped. Clicking the row used to produce
  // exactly such a direct sound through the global ui.button listener, so the
  // project cue never played. Declaring the cue on the row plays it directly
  // and opts the row out of that listener.
  const item = read("WorkspaceSidebarItem.tsx");
  const trigger = item.indexOf("CollapsibleTrigger");
  const row = item.slice(trigger, item.indexOf("data-testid", trigger));
  assert.match(row, /data-zaicode-sound="sidebar\.project"/);

  // The catalog moved to the asset-free model when Wave 3 split it out of the
  // engine; the listener itself still lives with the playback engine.
  const events = read("zaicode/zaicodeSoundSettingsModel.ts");
  const engine = read("zaicode/zaicodeSoundEvents.ts");
  // SRC-060 moved the click classifier into zaicodeSoundVoices.ts (asset-free,
  // tested directly in zaicodeSoundEvents.test.ts); the listener plays its answer.
  const voices = read("zaicode/zaicodeSoundVoices.ts");
  assert.ok(
    voices.includes('closest("[data-zaicode-sound]'),
    "the generic listener honours the declarative opt-out",
  );
  assert.ok(engine.includes('addEventListener("click"'), "the click listener is still wired");
  assert.ok(engine.includes("zaicodeClickSoundFor(target"), "the click listener asks the classifier");
  assert.ok(voices.includes('return "ui.button"'), "ui.button is still the generic button cue");
});
