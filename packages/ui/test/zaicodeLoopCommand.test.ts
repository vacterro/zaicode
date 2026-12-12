import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  LOOP_MAX_COUNT,
  expandLoopTexts,
  parseLoopCommand,
  parseV4VisibleSlashCommand,
} from "../src/v4/slashCommands.js";
import {
  isZaicodeComposerSeedLoopEvent,
  zaicodeComposerSeedLoopMatches,
} from "../src/v4/loopCommandSeed.js";

// `/loop <n> "<text>"`: one submit expands into n ordinary queued prompts
// through the existing sendText admission path (SessionPane). These tests pin
// the parser (every malformed shape refuses, nothing reaches admission) and
// the expansion order; the SessionPane wiring is pinned by source assertions.

test("quoted form parses count and text", () => {
  assert.deepEqual(parseLoopCommand('3 "check the build"'), {
    ok: true,
    count: 3,
    text: "check the build",
  });
});

test("unquoted rest-of-line form parses", () => {
  assert.deepEqual(parseLoopCommand("3 check the build"), {
    ok: true,
    count: 3,
    text: "check the build",
  });
});

test("escaped quote inside quoted text is a literal quote", () => {
  assert.deepEqual(parseLoopCommand('2 "say \\"hi\\" now"'), {
    ok: true,
    count: 2,
    text: 'say "hi" now',
  });
});

test("boundary counts 1 and 50 are accepted", () => {
  assert.equal(parseLoopCommand('1 "x"').ok, true);
  assert.equal(parseLoopCommand(`50 "x"`).ok, true);
  assert.equal(LOOP_MAX_COUNT, 50);
});

test("0, negative and 51 are out of range", () => {
  for (const input of ['0 "x"', '-2 "x"', '51 "x"', '999 "x"']) {
    assert.deepEqual(parseLoopCommand(input), { ok: false, reason: "countOutOfRange" }, input);
  }
});

test("non-numeric and fractional counts are refused", () => {
  for (const input of ['abc "x"', 'two "x"', '1.5 "x"', '"x"']) {
    assert.deepEqual(parseLoopCommand(input), { ok: false, reason: "nonNumericCount" }, input);
  }
});

test("missing count is refused", () => {
  assert.deepEqual(parseLoopCommand(""), { ok: false, reason: "missingCount" });
  assert.deepEqual(parseLoopCommand("   "), { ok: false, reason: "missingCount" });
});

test("empty or missing text is refused", () => {
  for (const input of ["3", '3 ""', '3 "   "']) {
    assert.deepEqual(parseLoopCommand(input), { ok: false, reason: "missingText" }, input);
  }
});

test("unterminated quote is refused, never silently sent", () => {
  assert.deepEqual(parseLoopCommand('3 "check the build'), {
    ok: false,
    reason: "unterminatedQuote",
  });
  assert.deepEqual(parseLoopCommand('3 "'), { ok: false, reason: "unterminatedQuote" });
});

test("trailing text after the closing quote is refused", () => {
  assert.deepEqual(parseLoopCommand('3 "x" extra'), {
    ok: false,
    reason: "trailingAfterQuote",
  });
});

test("visible slash parser routes /loop and /loop-malformed", () => {
  assert.deepEqual(parseV4VisibleSlashCommand('/loop 3 "check the build"'), {
    kind: "loop",
    count: 3,
    text: "check the build",
    displayText: '/loop 3 "check the build"',
  });
  assert.deepEqual(parseV4VisibleSlashCommand("/loop 3 check the build"), {
    kind: "loop",
    count: 3,
    text: "check the build",
    displayText: "/loop 3 check the build",
  });
  const invalid = parseV4VisibleSlashCommand('/loop 0 "x"');
  assert.deepEqual(invalid?.kind, "invalidLoop");
  const missing = parseV4VisibleSlashCommand("/loop");
  assert.deepEqual(missing?.kind, "invalidLoop");
});

test("visible slash parser ignores /loop with attachments (ordinary send)", () => {
  assert.equal(parseV4VisibleSlashCommand('/loop 2 "x"', [{}]), null);
});

test("expansion yields n identical copies in order", () => {
  assert.deepEqual(expandLoopTexts(3, "check the build"), [
    "check the build",
    "check the build",
    "check the build",
  ]);
  assert.deepEqual(expandLoopTexts(1, "once"), ["once"]);
  assert.equal(expandLoopTexts(LOOP_MAX_COUNT, "x").length, LOOP_MAX_COUNT);
  assert.deepEqual(expandLoopTexts(0, "x"), []);
  assert.deepEqual(expandLoopTexts(-1, "x"), []);
  assert.deepEqual(expandLoopTexts(2.5, "x"), []);
});

test("seed event matches only its own workspace composer", () => {
  const event = new CustomEvent("zaicode:composer-seed-loop", {
    detail: { workspacePath: "C:\\repo", workspaceIdentity: null },
  });
  assert.equal(isZaicodeComposerSeedLoopEvent(event), true);
  assert.equal(zaicodeComposerSeedLoopMatches(event.detail, "C:\\repo", undefined), true);
  assert.equal(zaicodeComposerSeedLoopMatches(event.detail, "C:\\other", undefined), false);
  assert.equal(
    zaicodeComposerSeedLoopMatches(event.detail, "C:\\repo", "remote"),
    false,
  );
  assert.equal(isZaicodeComposerSeedLoopEvent(new Event("zaicode:composer-seed-loop")), false);
});

const SOURCE = (path: string) =>
  readFileSync(join(import.meta.dirname, "..", "src", path), "utf8").replace(/\r\n/g, "\n");

test("SessionPane expands /loop through ordinary sendText admission, remainder queued", () => {
  const pane = SOURCE("v4/SessionPane.tsx");
  // Expansion computed in the single submit funnel, before any admission.
  assert.match(pane, /expandLoopTexts\(slashCommand\.count, slashCommand\.text\)/);
  // First copy goes out as the ordinary first send; remainder admitted with
  // explicit queued delivery through the same dispatchSubmissionCommand path.
  assert.match(pane, /requestedDelivery: "queue"/);
  assert.match(pane, /admitLoopRemainder\(sessionId\)/);
  assert.match(pane, /admitLoopRemainder\(result\.sessionId\)/);
  assert.match(pane, /admitLoopRemainder\(prewarm\.sessionId\)/);
  assert.match(pane, /admitLoopRemainder\(newSessionId\)/);
  // Malformed input is blocked before draft promotion / admission.
  assert.match(pane, /slashCommand\?\.kind === "invalidLoop"/);
});

test("copies 2..n never repeat the held-queue choice of the first send", () => {
  // The operator chose "clear the queue" or "keep the queue" once, for the
  // first copy. Repeating clearQueueAndSend on later copies could wipe the
  // copies already queued when the first turn ends early.
  const pane = SOURCE("v4/SessionPane.tsx");
  const start = pane.indexOf("const admitLoopRemainder = async");
  const end = pane.indexOf("const prewarmTargetBeforeSend", start);
  assert.ok(start > 0 && end > start);
  const remainder = pane.slice(start, end);
  assert.match(remainder, /requestedDelivery: "queue"/);
  assert.doesNotMatch(remainder, /\bheldQueueDisposition\b|\bexpectedHeldQueueItemIds\b/);
});

test("Composer seeds the /loop template without overwriting a draft", () => {
  const composer = SOURCE("v4/ConversationComposer.tsx");
  assert.match(composer, /zaicodeComposerSeedLoopEventName/);
  assert.match(composer, /setText\('\/loop 2 "'\)/);
  assert.match(composer, /if \(current\.trim\(\)\) return;/);
});

test("panel registers /loop only outside side-chat and read-only", () => {
  const pane = SOURCE("v4/SessionPane.tsx");
  assert.match(pane, /value: "loop"/);
  assert.match(pane, /chat\.slash\.app\.loop\.description/);
  assert.match(pane, /!readOnly && !selectionSideChat/);
});
