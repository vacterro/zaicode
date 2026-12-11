// T-517 RED/GREEN controls for the pane's automatic-retry scheduling.
//
// The reported regression was a countdown that disappeared with no further attempt
// scheduled: `run(true)` cleared the deadline and forced a render, then dropped the
// submit on a `.catch` that only logged, and the scheduling effect named neither the
// Retry-After nor the fallback-route readiness among its dependencies. A rejected
// resend therefore changed nothing the effect was watching, no timer came back, and
// the session sat there with no retry pending.
//
// These controls run at the level the contract actually lives: the pure delay/deadline
// decision the effect calls, the durable deadline it persists, and the budget rules a
// throw-before-dispatch submit obeys. The dependency-list control is structural because
// this package has no React renderer harness -- it is the only way to catch "an input
// changed but the effect did not re-run", which is a property of the list, not of any
// value in it.

if (typeof (globalThis as any).localStorage === "undefined" || !(globalThis as any).localStorage?.getItem) {
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (key: string) => (memStore.has(key) ? memStore.get(key)! : null),
    setItem: (key: string, val: string) => void memStore.set(key, String(val)),
    removeItem: (key: string) => void memStore.delete(key),
    clear: () => void memStore.clear(),
  };
}

import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  bumpZaicodeAutoRetryAttempt,
  refundZaicodeAutoRetryAttempt,
  zaicodeAutoRetryAttempts,
  zaicodeAutoRetryDeadline,
  zaicodeAutoRetryDelay,
} from "../src/zaicode/zaicodeAutoRetry.js";
// T-524: the retry must not outlive the goal it belonged to.
import {
  bumpZaicodeSubmitFailure,
  clearZaicodeRetrySafety,
  clearZaicodeRetryDeadline,
  currentZaicodeRetrySafety,
  readZaicodeRetryDeadline,
  setZaicodeRetryDeadline,
} from "../src/zaicode/zaicodeRetrySafety.js";
import { zaicodeRetryDelayMs } from "../src/zaicode/zaicodeRetryPolicy.js";

const SESSION = "sess_t517";
const EPISODE = "err_at_1000";

test("RED T-517-D1: the delay reads every input that decides it", () => {
  const nominal = zaicodeRetryDelayMs(60);
  assert.equal(zaicodeAutoRetryDelay({ intervalSec: 60, quotaFallbackReady: false }), nominal);
  // SRC-269: a trustworthy Retry-After wins over the local nominal estimate.
  assert.equal(zaicodeAutoRetryDelay({ intervalSec: 60, retryAfterMs: 5_000, quotaFallbackReady: false }), 5_000);
  // ...but it is capped, so one hostile header cannot park the session for a day.
  assert.equal(zaicodeAutoRetryDelay({ intervalSec: 60, retryAfterMs: 99_999_999, quotaFallbackReady: false }), 3_600_000);
  // A ready alternative route must NOT wait out the exhausted route's Retry-After.
  assert.equal(zaicodeAutoRetryDelay({ intervalSec: 60, retryAfterMs: 5_000, quotaFallbackReady: true }), 200);
  // A non-positive or absent Retry-After is not a wait.
  assert.equal(zaicodeAutoRetryDelay({ intervalSec: 60, retryAfterMs: 0, quotaFallbackReady: false }), nominal);
});

test("RED T-517-D2: remounting the same episode resumes the remaining wait", () => {
  clearZaicodeRetrySafety();
  // The durable reader compares against the real clock, so anchor the wait to now.
  const now = Date.now() + 1_000_000;
  const first = zaicodeAutoRetryDeadline({
    intervalSec: 60,
    quotaFallbackReady: false,
    now,
    sessionId: SESSION,
    episode: EPISODE,
  });
  assert.equal(first, now + zaicodeRetryDelayMs(60));

  // Persist, then ask again later -- a remount must continue the same countdown.
  setZaicodeRetryDeadline(SESSION, first, EPISODE, zaicodeRetryDelayMs(60));
  const resumed = zaicodeAutoRetryDeadline({
    intervalSec: 60,
    quotaFallbackReady: false,
    now: now + 10_000,
    sessionId: SESSION,
    episode: EPISODE,
  });
  assert.equal(resumed, first, "a remount must not restart the wait from scratch");
});

test("RED T-517-D3: an elapsed, foreign-episode or changed-basis deadline is dropped", () => {
  clearZaicodeRetrySafety();
  const now = Date.now() + 2_000_000;
  const delay = zaicodeRetryDelayMs(60);

  setZaicodeRetryDeadline(SESSION, now + delay, EPISODE, delay);
  // A new error episode is a new wait, never a late knock on the old one.
  assert.equal(
    zaicodeAutoRetryDeadline({ intervalSec: 60, quotaFallbackReady: false, now: now + 5, sessionId: SESSION, episode: "err_at_2000" }),
    now + 5 + delay,
  );

  // A deadline that already elapsed (real clock, not this test's future `now`) must be
  // dropped, not fired late.
  setZaicodeRetryDeadline(SESSION, Date.now() - 1_000, EPISODE, delay);
  assert.equal(
    zaicodeAutoRetryDeadline({ intervalSec: 60, quotaFallbackReady: false, now: now + 5_000, sessionId: SESSION, episode: EPISODE }),
    now + 5_000 + delay,
  );

  // The wait basis changed (a fallback route is ready), so the old deadline is stale.
  setZaicodeRetryDeadline(SESSION, now + delay, EPISODE, delay);
  assert.equal(
    zaicodeAutoRetryDeadline({ intervalSec: 60, quotaFallbackReady: true, now: now + 5, sessionId: SESSION, episode: EPISODE }),
    now + 205,
  );

  // Clearing drops it outright.
  clearZaicodeRetryDeadline(SESSION);
  assert.equal(readZaicodeRetryDeadline(SESSION, EPISODE, delay), null);
});

test("RED T-517-D4: a submit that never left the client does not spend the dispatch budget", () => {
  clearZaicodeRetrySafety();
  bumpZaicodeAutoRetryAttempt(SESSION);
  bumpZaicodeAutoRetryAttempt(SESSION);
  assert.equal(zaicodeAutoRetryAttempts(SESSION), 2);

  refundZaicodeAutoRetryAttempt(SESSION);
  assert.equal(zaicodeAutoRetryAttempts(SESSION), 1, "the attempt is handed back");
  // Refunding at zero must not go negative and re-open a spent session.
  refundZaicodeAutoRetryAttempt(SESSION);
  refundZaicodeAutoRetryAttempt(SESSION);
  assert.equal(zaicodeAutoRetryAttempts(SESSION), 0);
  assert.equal(currentZaicodeRetrySafety().attempts[SESSION], undefined);

  // The throw itself is still bounded, so a surface that always throwing cannot retry for ever.
  let failures = bumpZaicodeSubmitFailure(SESSION);
  assert.equal(failures, 1);
  failures = bumpZaicodeSubmitFailure(SESSION);
  assert.equal(failures, 2);
  assert.equal(currentZaicodeRetrySafety().submitFailures?.[SESSION], 2);
});

test("RED T-517-D5: the durable deadline survives a renderer reload", () => {
  clearZaicodeRetrySafety();
  const delay = zaicodeRetryDelayMs(60);
  const at = Date.now() + delay;
  setZaicodeRetryDeadline(SESSION, at, EPISODE, delay);
  const raw = (globalThis as any).localStorage.getItem("zaicode-retry-safety-v1");
  assert.ok(raw && raw.includes("retryDeadlines"), "the deadline is durable, not renderer-local");
  assert.equal(
    readZaicodeRetryDeadline(SESSION, EPISODE, delay),
    at,
    "the durable deadline is read back unchanged",
  );
});

test("STRUCTURAL T-517-D6: the scheduling effect watches every delay input", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/zaicode/zaicodeAutoRetry.ts"), "utf8");
  const body = source.slice(source.indexOf("const episode = errorKey;"));
  const deps = body.slice(body.indexOf("}, ["));

  // `zaicodeAutoRetryDelay` reads exactly these; omitting any of them from the
  // dependencies lets the wait change without the effect re-arming the timer.
  for (const input of ["intervalSec", "error?.attribution?.retryAfterMs", "params.quotaFallbackReady"]) {
    assert.ok(deps.includes(input), `the scheduling effect must depend on ${input}`);
  }
  // A failed submit has to re-arm, and this is the only input it changes.
  assert.ok(deps.includes("rearmReason"), "a rejected submit must re-arm the countdown");
  assert.ok(deps.includes("errorKey"), "the retry episode is a dependency");
  assert.ok(deps.includes("actionKey"), "the scheduled action is a dependency");
});

test("T-524 RED: a goal that became terminal settles the pending automatic retry", async () => {
  const { zaicodeGoalTerminalForSession, zaicodeGoalTerminalBlocksAutomaticSend } = await import(
    "../src/zaicode/zaicodeGoalTerminal.js"
  );
  // Reported while the goal was open, terminal now: closed work, no resend.
  assert.equal(
    zaicodeGoalTerminalBlocksAutomaticSend({ goalTerminalAtReport: false, goalTerminalNow: true }),
    true,
  );
  // A finished goal that had already completed when the failure was reported is
  // new human work: its retry stays legitimate.
  assert.equal(
    zaicodeGoalTerminalBlocksAutomaticSend({ goalTerminalAtReport: true, goalTerminalNow: true }),
    false,
  );
  assert.equal(
    zaicodeGoalTerminalBlocksAutomaticSend({ goalTerminalAtReport: false, goalTerminalNow: false }),
    false,
    "genuinely incomplete work keeps its recoverable retry",
  );

  // The live fact is read from the canonical published brief, never from text.
  const { useZaicodeSessionBriefs } = await import("../src/zaicode/zaicodeContinue.js");
  const brief = {
    sessionId: SESSION,
    title: "t",
    projectKey: "p",
    workspacePath: "/w",
    running: false,
    waiting: false,
    failed: false,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1,
    model: null,
    unreadAt: null,
    goalStatus: "complete" as const,
    goalObjective: "cc all",
  };
  useZaicodeSessionBriefs.getState().publish([brief]);
  assert.equal(zaicodeGoalTerminalForSession(SESSION), true);
  useZaicodeSessionBriefs.getState().publish([{ ...brief, goalStatus: "active" }]);
  assert.equal(zaicodeGoalTerminalForSession(SESSION), false);
});
