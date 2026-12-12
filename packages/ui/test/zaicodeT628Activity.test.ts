import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  normalizeZaicodeAutoProjects,
  resolveZaicodeAutoPolicy,
  type ZaicodeAutoPolicy,
} from "@zcode/shared";
import type { ZCodeTaskMeta } from "@zcode/shared";
import {
  attachTaskListRowActivity,
  getTaskListRowActivity,
  isTaskListRowActive,
} from "../src/v4/taskListRowActivity.js";
import { deriveTaskLeadingIndicator } from "../src/lib/taskListItemPresentation.js";
import { zaicodeSessionStateOf } from "../src/zaicode/zaicodeSessionState.js";
import {
  ZAICODE_BACKGROUND_STALL_MS,
  zaicodeSessionBackgroundActive,
  zaicodeSessionBackgroundStale,
  zaicodeSessionForegroundActive,
  zaicodeSessionStalled,
  zaicodeSessionWorking,
} from "../src/zaicode/zaicodeStall.js";

// T-628: "a forgotten background terminal made the project look WORKING after
// the turn ended", and "Collect must be a choice, not something AUTO does".
// The two facts are separate here: WORKING is the agent's turn, background work
// is its own BG indicator, and automatic collect has its own OFF default.

const source = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8");
const MINUTE = 60_000;
const HOUR = 3_600_000;

function task(
  id: string,
  phase: "running" | "completedSuccess",
  lastActivityAt: number,
  hasBackgroundWork = false,
  sessionEnded?: boolean,
  status: "running" | "completed" = "running",
): ZCodeTaskMeta {
  return attachTaskListRowActivity(
    { taskId: id, title: id, status, updatedAt: lastActivityAt } as unknown as ZCodeTaskMeta,
    { phase, lastActivityAt, hasBackgroundWork, ...(sessionEnded === undefined ? {} : { sessionEnded }) },
  );
}

test("T628: a stale background record stops claiming WORKING but keeps its BG claim", () => {
  const now = 100 * HOUR;
  // A background job that keeps reporting stays a live BG claim (SRC-129), but
  // T-633: it never makes the AGENT look RUNNING.
  const liveBackground = task("bg-live", "completedSuccess", now - 5 * MINUTE, true, true, "completed");
  assert.equal(zaicodeSessionWorking(liveBackground, now), true);
  assert.equal(zaicodeSessionBackgroundActive(liveBackground), true);
  assert.equal(zaicodeSessionBackgroundStale(liveBackground, now), false);
  assert.equal(zaicodeSessionForegroundActive(liveBackground, now), false);
  assert.equal(zaicodeSessionStateOf(liveBackground, now), "idle", "Agent: IDLE, Background: 1 running");
  // The zombie: the record still says running, the turn settled long ago.
  const staleBackground = task(
    "bg-stale",
    "completedSuccess",
    now - (ZAICODE_BACKGROUND_STALL_MS + 16 * MINUTE),
    true,
    true,
    "completed",
  );
  assert.equal(isTaskListRowActive(staleBackground), true, "ordering still sees the record");
  assert.equal(zaicodeSessionStalled(staleBackground, now), true);
  assert.equal(zaicodeSessionWorking(staleBackground, now), false);
  assert.equal(zaicodeSessionBackgroundActive(staleBackground), true, "the BG badge owns the claim");
  assert.equal(zaicodeSessionStateOf(staleBackground, now), "idle", "MAIN is not MONITORED as RUNNING");
  assert.equal(
    deriveTaskLeadingIndicator(staleBackground, getTaskListRowActivity(staleBackground), now),
    "none",
    "the row stops spinning a clock that lies",
  );
});

test("T628: a stale foreground turn is not RUNNING either", () => {
  const now = 100 * HOUR;
  const quiet = task("fg-stale", "running", now - 11 * HOUR, false, false);
  assert.equal(zaicodeSessionWorking(quiet, now), false);
  assert.equal(zaicodeSessionStateOf(quiet, now), "idle");
  assert.equal(zaicodeSessionBackgroundActive(quiet), false);
  // A finished session keeps its own state.
  const done = task("done", "completedSuccess", now - 5 * HOUR, false, true, "completed");
  assert.equal(zaicodeSessionWorking(done, now), false);
  assert.equal(zaicodeSessionStateOf(done, now), "idle");
});

test("T628: the sidebar renders background work as its own compact indicator", () => {
  const row = source("WorkspaceSidebarItem.tsx");
  assert.match(row, /data-zaicode-project-background=/);
  assert.match(row, /data-zaicode-project-background-stale=/);
  assert.match(row, /zaicodeSessionBackgroundActive\(task\)/);
  assert.match(row, /zaicodeSessionForegroundActive\(task, zaicodeStallNow\)/);
  // Archive/idle decisions read the stall-aware predicate, not the raw record.
  assert.match(row, /zaicodeSessionWorking\(task, Date\.now\(\)\)/);
  assert.doesNotMatch(row, /filter\(isTaskListRowActive\)/);
  const state = source("zaicode/zaicodeSessionState.ts");
  assert.match(state, /zaicodeSessionForegroundActive\(task, now\)/);
  assert.doesNotMatch(state, /zaicodeSessionWorking\(task, now\)/);
});

test("T628: Auto Collect defaults OFF, normalizes, and resolves per project", () => {
  const global: ZaicodeAutoPolicy = { smartMode: true, autoAudits: true, maxCycles: 10, autoCollect: false };
  assert.equal(resolveZaicodeAutoPolicy(global, "").autoCollect, false);
  assert.equal(
    resolveZaicodeAutoPolicy({ ...global, autoCollect: true }, "").autoCollect,
    true,
  );
  // An old settings object without the field resolves to OFF, never to AUTO's value.
  const legacy = { smartMode: true, autoAudits: true, maxCycles: 10 } as ZaicodeAutoPolicy;
  assert.equal(resolveZaicodeAutoPolicy(legacy, "").autoCollect, false);
  assert.deepEqual(normalizeZaicodeAutoProjects({ p: { autoCollect: true, smartMode: false } }), {
    p: { autoCollect: true, smartMode: false },
  });
  assert.deepEqual(
    normalizeZaicodeAutoProjects({ p: { autoCollect: "yes" } }),
    {},
    "a non-boolean override is not persisted",
  );
  assert.deepEqual(
    resolveZaicodeAutoPolicy(global, "p"),
    { smartMode: true, autoAudits: true, maxCycles: 10, autoCollect: false },
  );
  assert.equal(
    resolveZaicodeAutoPolicy(
      { ...global, autoCollect: true, autoProjects: { p: { autoCollect: false } } },
      "p",
    ).autoCollect,
    false,
    "a project can keep collect OFF while the global default is ON",
  );
});

test("T628: Auto Collect is exposed as its own context-menu preference and dispatch gate", () => {
  const panel = source("zaicode/ZaicodeAutoSettings.tsx");
  assert.match(panel, /fmt\("zaicode\.autoSettings\.collectPackages"\)/);
  assert.match(panel, /setAutoCollect/);
  const service = source("../../services/src/zaicode/zaicodeAuditService.ts");
  assert.match(service, /autoCollect: \(raw as \{ autoCollect\?: unknown \} \| null\)\?\.autoCollect === true/);
  assert.match(service, /async setAutoCollect\(/);
  const supervisor = source("zaicode/zaicodeBackgroundSupervisor.ts");
  assert.match(supervisor, /resolveZaicodeAutoPolicy\(autoSettings, projectKey\)/);
  assert.match(supervisor, /autoCollect: autoPolicy\.autoCollect/);
  assert.match(supervisor, /classification\.collectEligible === true/);
});
