import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  withZaicodeAutoGoal,
  zaicodeAutoGoalEnabled,
  ZAICODE_AUTO_GOAL_SUFFIX,
} from "../src/zaicode/zaicodeAutoGoal.js";

const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), "utf8");
const composer = read("v4/ConversationComposer.tsx");
const button = read("zaicode/ZaicodeAutoGoalButton.tsx");

test("an enabled project gets the goal on its own line and nothing else changes", () => {
  assert.equal(
    withZaicodeAutoGoal("Take the handoff and finish the board", true),
    `Take the handoff and finish the board\n${ZAICODE_AUTO_GOAL_SUFFIX}`,
  );
  assert.equal(ZAICODE_AUTO_GOAL_SUFFIX, "/goal cc all");
  // Off, or an unattached draft scope with no project: the text is the operator's alone.
  assert.equal(withZaicodeAutoGoal("Take the handoff", false), "Take the handoff");
  assert.equal(withZaicodeAutoGoal("  Take the handoff  ", false), "  Take the handoff  ");
  // A goal the operator wrote by hand is not doubled.
  assert.equal(withZaicodeAutoGoal("/goal cc all", true), "/goal cc all");
  assert.equal(withZaicodeAutoGoal("do it\n/goal cc all", true), "do it\n/goal cc all");
  assert.equal(withZaicodeAutoGoal("do it /goal T-9", true), "do it /goal T-9");
  // An empty handoff is the "hit & go" the queue placeholder advertises: it still needs the goal.
  assert.equal(withZaicodeAutoGoal("", true), ZAICODE_AUTO_GOAL_SUFFIX);
});

test("the mode is per project, off only where the operator turned it off", () => {
  assert.equal(zaicodeAutoGoalEnabled({ off: {} }, "V:/work/one"), true);
  assert.equal(zaicodeAutoGoalEnabled({ off: { "V:/work/two": true } }, "V:/work/two"), false);
  assert.equal(zaicodeAutoGoalEnabled({ off: { "V:/work/two": true } }, "V:/work/one"), true);
  // No project key at all is not a goal for some other project to inherit.
  assert.equal(zaicodeAutoGoalEnabled({ off: {} }, "   "), false);
});

test("the composer sends the operator's words unedited and arms the terminal tail instead", () => {
  // T-482 (SRC-345): the suffix no longer rides in the outgoing body -- the
  // operator's message text is never modified. Auto Goal ON arms ONE typed,
  // auto-owned terminal goal op (zaicodeAutoGoalTail) discharged after the
  // user-work queue drains.
  assert.doesNotMatch(
    composer,
    /withZaicodeAutoGoal\(trimmed/,
    "the composer must not append the goal to the operator's own text",
  );
  assert.match(composer, /const goalText = trimmed;/);
  assert.match(composer, /serializeComposerPromptContexts\(goalText, \{/);
  assert.match(
    composer,
    /armZaicodeAutoGoalTail\(\{ projectKey: workspaceKey, sessionId: sessionId \?\? null \}\)/,
    "an eligible Auto-Goal submission arms the dynamic terminal tail",
  );
  // History and the editor keep the operator's own words.
  assert.match(composer, /appendPromptHistoryEntry\(promptHistoryBeforeSend, trimmed\)/);
  assert.doesNotMatch(composer, /updateComposerContent\(\{ text: promptText \}\)/);
});

test("the composer carries the switch and keys it to the project", () => {
  // Calm pass: the switch lives in the SAIPEN strip's ⋯ More menu (keyed by
  // the resolved workspace key), not beside Send.
  const strip = read("prompt-editor/ZaicodeSaipenControls.tsx");
  assert.match(strip, /<ZaicodeAutoGoalButton workspaceKey=\{composerKey\} sessionId=\{sessionId\} \/>/);
  assert.match(composer, /useZaicodeAutoGoal\(\(state\) => zaicodeAutoGoalEnabled\(state, workspaceKey\)\)/);
  // On is highlighted and announced pressed; off is neither.
  assert.match(button, /enabled \? "on" : "off"/);
  assert.match(button, /aria-pressed=\{enabled\}/);
  assert.match(button, /enabled && "bg-selected text-foreground"/);
  assert.match(button, /onClick=\{\(\) => toggle\(workspaceKey\)\}/);
});