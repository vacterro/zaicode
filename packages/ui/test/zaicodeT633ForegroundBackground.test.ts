import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { attachTaskListRowActivity, isTaskListRowActive } from "../src/v4/taskListRowActivity.js";
import { deriveTaskLeadingIndicator } from "../src/lib/taskListItemPresentation.js";
import { zaicodeSessionStateOf } from "../src/zaicode/zaicodeSessionState.js";
import {
  ZAICODE_BACKGROUND_STALL_MS,
  zaicodeSessionBackgroundActive,
  zaicodeSessionBackgroundStale,
  zaicodeSessionForegroundActive,
  zaicodeSessionLastHeard,
} from "../src/zaicode/zaicodeStall.js";

// T-633 / SRC-471 §11: "a background terminal must not masquerade as foreground
// model execution". The agent's own turn is the only source of RUNNING; live
// background work is its own counted fact, and the broad activity predicate
// stays available for ordering and dependency gating.

const MINUTE = 60_000;
const HOUR = 3_600_000;

function task(
  id: string,
  phase: "running" | "completedSuccess",
  lastActivityAt: number,
  hasBackgroundWork = false,
  sessionEnded?: boolean,
): ZCodeTaskMeta {
  return attachTaskListRowActivity(
    {
      taskId: id,
      title: id,
      status: phase === "running" ? "running" : "completed",
      updatedAt: lastActivityAt,
    } as unknown as ZCodeTaskMeta,
    { phase, lastActivityAt, hasBackgroundWork, ...(sessionEnded === undefined ? {} : { sessionEnded }) },
  );
}

test("foreground completes while a useful background test continues: Agent IDLE, Background 1 running", () => {
  const now = 100 * HOUR;
  const settledWithBackground = task("bg", "completedSuccess", now - 5 * MINUTE, true, true);
  assert.equal(zaicodeSessionStateOf(settledWithBackground, now), "idle");
  assert.equal(zaicodeSessionForegroundActive(settledWithBackground, now), false);
  assert.equal(zaicodeSessionBackgroundActive(settledWithBackground), true);
  assert.equal(zaicodeSessionBackgroundStale(settledWithBackground, now), false);
  assert.equal(deriveTaskLeadingIndicator(settledWithBackground, null, now), "none");
});

test("foreground completes while obsolete background tasks remain: still not RUNNING", () => {
  const now = 100 * HOUR;
  const obsolete = task("obsolete", "completedSuccess", now - (ZAICODE_BACKGROUND_STALL_MS + 6 * HOUR), true, true);
  assert.equal(zaicodeSessionStateOf(obsolete, now), "idle");
  assert.equal(zaicodeSessionBackgroundStale(obsolete, now), true);
  assert.equal(isTaskListRowActive(obsolete), true, "ordering may still consider it busy");
});

test("background activity refreshes last-heard while the foreground indicator stays idle", () => {
  const now = 100 * HOUR;
  const fresh = task("fresh-bg", "completedSuccess", now - MINUTE, true, true);
  assert.equal(zaicodeSessionLastHeard(fresh), now - MINUTE);
  assert.equal(zaicodeSessionStateOf(fresh, now), "idle");
  const quiet = task("quiet-bg", "completedSuccess", now - (ZAICODE_BACKGROUND_STALL_MS + MINUTE), true, true);
  assert.equal(zaicodeSessionBackgroundStale(quiet, now), true);
  assert.equal(zaicodeSessionStateOf(quiet, now), "idle");
});

test("a live foreground turn is still RUNNING even with background work alongside", () => {
  const now = 100 * HOUR;
  const both = task("both", "running", now - MINUTE, true, false);
  assert.equal(zaicodeSessionForegroundActive(both, now), true);
  assert.equal(zaicodeSessionStateOf(both, now), "running");
  assert.equal(isTaskListRowActive(both), true);
});
