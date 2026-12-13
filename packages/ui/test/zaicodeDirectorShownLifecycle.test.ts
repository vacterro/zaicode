import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeAuditAutopilotProject } from "@zcode/shared";
import { directorShownLifecycle } from "../src/zaicode/zaicodeAuditAutopilotView.js";

const AT = "2026-12-13T10:00:00.000Z";

function project(overrides: Partial<ZaicodeAuditAutopilotProject>) {
  return {
    state: "RUNNING",
    stop: null,
    directorLifecycle: {
      stage: "AUDITING",
      detail: "Wave 1 of 3",
      updatedAt: AT,
      nextAction: "Read the report",
    },
    ...overrides,
  } as ZaicodeAuditAutopilotProject;
}

test("a working project shows the stage the Director recorded", () => {
  assert.equal(directorShownLifecycle(project({}))?.stage, "AUDITING");
});

test("a project parked for the operator never reads as still auditing", () => {
  const reason = "repair needs authority, and this campaign recorded no persistent grant";
  const later = "2026-12-13T10:05:00.000Z";
  for (const state of ["BLOCKED", "NO_PROGRESS", "WAITING_AUTHORIZATION", "STOPPED"] as const) {
    assert.deepEqual(
      directorShownLifecycle(
        project({ state, stop: { by: "blocked", code: null, reason, at: later } as never }),
      ),
      { stage: state, detail: reason, nextAction: null, blockerCode: null, updatedAt: later },
    );
  }
});

test("a stage that already names the halt keeps its own words", () => {
  const recorded = { stage: "BLOCKED", detail: "Two unproductive reviews", updatedAt: AT } as const;
  assert.equal(
    directorShownLifecycle(project({ state: "BLOCKED", directorLifecycle: recorded })),
    recorded,
  );
});

test("no recorded stage stays absent, so the caller falls back to the state", () => {
  assert.equal(
    directorShownLifecycle(project({ state: "BLOCKED", directorLifecycle: null })),
    null,
  );
});
