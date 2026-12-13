import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";
import { ZAICODE_HOTKEY_ACTIONS } from "../src/zaicode/zaicodeHotkeys.js";
import {
  hasZaicodeNightHunt,
  parseZaicodeNightHunt,
  ZAICODE_NIGHT_HUNT_STAGES,
  zaicodeNightHuntTexts,
} from "../src/zaicode/zaicodeNightHunt.js";
import { ZAICODE_COMPOSER_DEFAULT_PREFS } from "../src/zaicode/zaicodeComposerPrefs.js";

const source = (path: string) =>
  readFileSync(join(import.meta.dirname, "../src", path), "utf8").replace(/\r\n/g, "\n");

test("one press is ten different stages in a fixed order, not one prompt ten times", () => {
  const texts = zaicodeNightHuntTexts(parseZaicodeNightHunt(""));
  assert.equal(texts.length, 10);
  assert.equal(new Set(texts).size, 10);
  texts.forEach((text, index) => {
    assert.ok(
      text.startsWith(`NIGHT HUNT ${index + 1}/10 — ${ZAICODE_NIGHT_HUNT_STAGES[index]!.title}\n`),
    );
    // What the operator asked for, in every stage: a working product, no ceiling on useful
    // work, and no busywork once there is none.
    assert.match(text, /Green tests are not the goal/);
    assert.match(text, /endlessly useful, not endlessly busy/);
    assert.match(text, /no quota and no ceiling/);
    assert.match(text, /no skipped, deleted or loosened checks/);
    assert.match(text, /No publishing, deploying, force-push, history rewrite or hard reset/);
    assert.match(text, /night log/);
  });
});

test("fewer stages keep the route: it still begins with the product and ends with the review", () => {
  for (const count of [2, 3, 5, 9]) {
    const texts = zaicodeNightHuntTexts({ count, focus: "" });
    assert.equal(texts.length, count);
    assert.match(texts[0]!, /Dusk: know the product/);
    assert.match(texts.at(-1)!, /Dawn: the hostile release review/);
  }
});

test("the typed form takes a count and a focus, and never refuses", () => {
  assert.deepEqual(parseZaicodeNightHunt("5 the installer"), { count: 5, focus: "the installer" });
  assert.deepEqual(parseZaicodeNightHunt("the installer"), { count: 10, focus: "the installer" });
  assert.deepEqual(parseZaicodeNightHunt("500"), { count: 10, focus: "" });
  assert.deepEqual(parseZaicodeNightHunt("0"), { count: 2, focus: "" });
  assert.match(
    zaicodeNightHuntTexts({ count: 2, focus: "the installer" })[1]!,
    /look hardest at: the installer/,
  );
  assert.deepEqual(parseV4VisibleSlashCommand("/nighthunt 3 queue"), {
    kind: "nightHunt",
    count: 3,
    focus: "queue",
    displayText: "/nighthunt 3 queue",
  });
  // A screenshot of what is wrong goes along with the first stage.
  assert.equal(parseV4VisibleSlashCommand("/nighthunt", [{}])?.kind, "nightHunt");
  assert.equal(parseV4VisibleSlashCommand("/nighthunters"), null);
});

test("a second press does not stack a second night on a queued one", () => {
  const texts = zaicodeNightHuntTexts(parseZaicodeNightHunt(""));
  assert.equal(hasZaicodeNightHunt(texts.slice(1)), true);
  assert.equal(hasZaicodeNightHunt(["hunt at night", "fix the NIGHT HUNT button"]), false);
  const pane = source("v4/SessionPane.tsx");
  const guard = pane.indexOf("hasZaicodeNightHunt((snapshotRef.current");
  assert.ok(
    guard > 0 && guard < pane.indexOf("let effectiveText = text;"),
    "refused before anything is sent",
  );
});

test("the stages run even when the queue was held: whoever asks for N turns asks the queue to run", () => {
  const pane = source("v4/SessionPane.tsx");
  const start = pane.indexOf("const admitLoopRemainder = async");
  const remainder = pane.slice(start, pane.indexOf("const prewarmTargetBeforeSend", start));
  assert.match(remainder, /!held\.queue\.autoDrain\) \{\s+await executeZaicodeQueueManualResume/);
  // And the button's way through a held queue is the dialog a typed message gets.
  const composer = source("v4/ConversationComposer.tsx");
  const direct = composer.slice(composer.indexOf("const handleDirectCommand = useCallback("));
  assert.match(
    direct.slice(0, 2200),
    /sendResult === "confirmationRequired"[\s\S]{0,200}setHeldQueueConfirmation\(\{\s+command,/,
  );
  assert.match(composer, /sendHeldCommand\(\s*heldQueueConfirmation\.command,\s*"keepQueueAndSend"/);
  assert.match(composer, /sendHeldCommand\(\s*heldQueueConfirmation\.command,\s*"clearQueueAndSend"/);
});

test("NIGHTHUNT is a button of the message box, always a line of the ⋯ menu, and a key to bind", () => {
  const strip = source("prompt-editor/ZaicodeSaipenControls.tsx");
  assert.equal(strip.match(/\{nightHuntButton\}/g)?.length, 3, "without SAIPEN, compact and full");
  assert.match(strip, /const nightHuntButton = composer\.showNightHunt \?/);
  assert.match(strip, /data-zaicode-action-word>NIGHTHUNT</);
  assert.match(strip, /registerZaicodeHotkeyHandler\("composer\.nightHunt"/);
  assert.equal(ZAICODE_COMPOSER_DEFAULT_PREFS.showNightHunt, true);
  assert.match(
    source("prompt-editor/ZaicodeComposerMoreMenu.tsx"),
    /<ZaicodeComposerMenuEntries \/>\n\s+\{nightHunt\}/,
  );
  assert.deepEqual(
    ZAICODE_HOTKEY_ACTIONS.find((entry) => entry.id === "composer.nightHunt")?.defaults,
    ["", ""],
  );
});
