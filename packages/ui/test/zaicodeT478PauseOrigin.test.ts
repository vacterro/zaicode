import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { queuePauseKinds } from "../src/v4/queueActionOutcome.js";

/**
 * T-478: the incident was a running session shown as "paused", with a note
 * implying an authorization the operator had never withheld -- over a goal the
 * runtime had parked on a blocked verdict, not one they had stopped.
 *
 * The pause note is the last place that claim can be made, so it must speak from
 * the stored origin: operator, system, or nothing at all. An unlabelled pause
 * (a row written before the origin existed) must not default to "you stopped it".
 * These tests also pin the source contract, because the origin is only honest if
 * every operator gesture writes it.
 */

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..", "src");
const source = (path: string): string =>
  readFileSync(join(srcRoot, path), "utf8").replace(/\r\n/g, "\n");

const panel =
  source("v4/ConversationQueuePanel.tsx") + source("v4/ConversationQueuePauseBanner.tsx");
const outcome = source("v4/queueActionOutcome.ts");
const pane = source("v4/SessionPane.tsx");

test("A: a system park is named as a park, not as the operator's own Stop", () => {
  const kinds = queuePauseKinds({
    autoDrain: false,
    goalStatus: "paused",
    goalPauseOrigin: "system",
  });
  assert.equal(kinds.sessionPaused, true);
  assert.equal(kinds.sessionPausedKind, "system");
  assert.ok(
    panel.includes('"chat.queue.sessionPausedNote.system"'),
    "the park has its own copy: blocked, not finished",
  );
  assert.ok(
    !/sessionPausedKind === "system"[\s\S]{0,120}sessionPausedNote\.operator/.test(panel),
    "a system park never falls through to the operator wording",
  );
});

test("B: an operator Stop keeps the wording that asks them to resume", () => {
  const kinds = queuePauseKinds({
    autoDrain: false,
    goalStatus: "paused",
    goalPauseOrigin: "operator",
  });
  assert.equal(kinds.sessionPausedKind, "operator");
  assert.ok(panel.includes('"chat.queue.sessionPausedNote.operator"'));
  // The queue-resume control cannot lift a session pause, and both copies say so.
  assert.ok(
    /sessionPausedNote\.operator[\s\S]{0,400}resume the goal/.test(
      readFileSync(join(here, "..", "src", "i18n", "locales", "en-US.ts"), "utf8"),
    ),
    "the operator copy states that continuing the queue does not resume the goal",
  );
});

test("C: an unlabelled pause claims nothing -- it does not default to an operator Stop", () => {
  const unknown = queuePauseKinds({ autoDrain: false, goalStatus: "paused" });
  assert.equal(unknown.sessionPaused, true, "the session is still genuinely paused");
  assert.equal(unknown.sessionPausedKind, "unknown", "no origin is invented from absence");

  const legacy = queuePauseKinds({
    autoDrain: false,
    goalStatus: "paused",
    goalPauseOrigin: null,
  });
  assert.equal(legacy.sessionPausedKind, "unknown");

  assert.ok(panel.includes('"chat.queue.sessionPausedNote"'), "the base key is the fallback");
  assert.ok(
    panel.includes('data-session-paused-kind={sessionPausedKind ?? "unknown"}'),
    "the note is addressable by kind in UI tests",
  );
});

test("D: the kind is null whenever the session is not paused", () => {
  for (const status of ["active", "verifying", "complete", "failed", "budget_limited"]) {
    const kinds = queuePauseKinds({
      autoDrain: true,
      goalStatus: status,
      goalPauseOrigin: "operator",
    });
    assert.equal(kinds.sessionPaused, false, status);
    assert.equal(kinds.sessionPausedKind, null, status);
  }
});

test("E: the projection carries the origin, and the pane passes it to the note", () => {
  assert.ok(
    outcome.includes("goalPauseOrigin") && outcome.includes('"operator" | "system" | null'),
    "the pause facts carry the origin",
  );
  assert.ok(
    pane.includes("goalPauseOrigin: snapshot?.goal?.pauseOrigin ?? null"),
    "the pane reads the origin off the goal projection",
  );
  assert.ok(
    pane.includes("sessionPausedKind={sessionPausedForQueue.sessionPausedKind}"),
    "the computed kind reaches the panel",
  );
});

test("F: every operator gesture stamps the origin, so the store never has to guess", () => {
  // The origin is written where the pause happens; if a gesture forgot to say so,
  // the note would silently fall back to "unknown" and lose the distinction again.
  const cliRoot = join(here, "..", "..", "..", "apps", "zcode-cli", "packages");
  const read = (p: string) => readFileSync(join(cliRoot, p), "utf8").replace(/\r\n/g, "\n");

  const goalCompact = read("bootstrap/src/zcode-protocol-v4/commands/handlers/goal-compact.ts");
  const sessionFlow = read("bootstrap/src/zcode-protocol-v4/commands/handlers/session-flow.ts");
  const serverOps = read("bootstrap/src/zcode-protocol/server-operations.ts");
  const completion = read("core/src/runtime/methods/target-completion-application.ts");

  assert.ok(
    goalCompact.includes('updateTargetStatus("paused", "operator")'),
    "/goal pause stamps the operator origin",
  );
  // T-620 §5: only an explicit operator Stop writes a durable pause. A technical
  // preemption (startNow, Suuna, internal recovery) keeps the goal ACTIVE, so the
  // bootstrap must not reach `pauseActiveGoal` from `preemptActiveTurnAndWait`.
  assert.ok(
    sessionFlow.includes("pauseActiveGoal(host, record)"),
    "an operator stop still pauses the goal",
  );
  assert.equal(
    /pauseActiveGoal\([^)]*"system"/.test(sessionFlow),
    false,
    "no technical preemption persists a system pause",
  );
  assert.equal(
    serverOps.match(/updateTargetStatus\("paused", "operator"\)/g)?.length,
    2,
    "both session/stop and goal pause stamp the operator origin",
  );
  assert.ok(
    /status: "paused",[\s\S]{0,400}?pauseOrigin: "system"/.test(completion),
    "a blocked verdict park stamps the system origin beside the paused status",
  );
});

test("G: the sidebar's continue reason never claims an operator Stop it cannot see", () => {
  // REVIEW pass 1 (T-478 review -> build): the queue note was fixed, but the
  // sidebar ▶ reason made the same claim from `goalStatus === "paused"` alone --
  // the exact status a blocked-verdict park writes without any operator Stop.
  // The brief carries no origin, so the reason states the observed status only.
  const continueSrc = source("zaicode/zaicodeContinue.ts");
  assert.ok(
    !/goalStatus === "paused"[\s\S]{0,120}was stopped/.test(continueSrc),
    "a bare paused status never becomes 'was stopped' in the sidebar reason",
  );
  assert.ok(
    !/goalStatus === "paused"[\s\S]{0,120}goal was stopped/.test(continueSrc),
    "the continue-all plan reason makes the same honest claim",
  );
  assert.ok(
    continueSrc.includes('"its goal is paused, not finished"') &&
      continueSrc.includes('"goal is paused, not finished"'),
    "both sidebar reasons say paused, not finished",
  );
});
