import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptHostDirectorHistoryPage,
  projectDirectorHistory,
} from "../src/zaicode/director/zaicodeDirectorHistory.js";

const events = Array.from({ length: 7 }, (_, index) => ({
  id: `ev-${index}`,
  at: `2026-11-24T01:0${index}:00.000Z`,
  project: "ZAICODE",
  workspaceKey: index % 2 === 0 ? "ZAICODE" : "SAIPEN",
  state: index === 4 ? "BLOCKED" : "RUNNING",
  stage: null,
  sourceHead: "abc",
  modelIdentity: index === 3 ? "provider/model" : null,
  policyFingerprint: null,
  evidence: index === 1 ? ["tool command failed"] : index === 2 ? ["tests PASS, build MATCH"] : [],
  kind: "JOB_TERMINAL",
}));

function campaigns(): any[] {
  return [{ autopilotId: "ap-1", directorEvents: events }];
}

test("history supports newest/oldest ordering and pagination over real lifecycle records", () => {
  const first = projectDirectorHistory(campaigns(), { page: 1, pageSize: 3 });
  assert.equal(first.total, 7);
  assert.equal(first.pageCount, 3);
  assert.equal(first.entries.length, 3);
  assert.deepEqual(first.entries.map((entry) => entry.eventId), ["ev-6", "ev-5", "ev-4"]);

  const oldest = projectDirectorHistory(campaigns(), { page: 1, pageSize: 3, order: "oldest" });
  assert.deepEqual(oldest.entries.map((entry) => entry.eventId), ["ev-0", "ev-1", "ev-2"]);

  const last = projectDirectorHistory(campaigns(), { page: 3, pageSize: 3 });
  assert.deepEqual(last.entries.map((entry) => entry.eventId), ["ev-0"]);
  const clamped = projectDirectorHistory(campaigns(), { page: 99, pageSize: 3 });
  assert.equal(clamped.page, 3);
});

test("filters use only recorded evidence and identity including BLOCKERS", () => {
  assert.equal(projectDirectorHistory(campaigns(), { filter: "MODEL" }).total, 1);
  assert.equal(projectDirectorHistory(campaigns(), { filter: "TOOLS" }).total, 1);
  assert.equal(projectDirectorHistory(campaigns(), { filter: "ERRORS" }).total, 1);
  assert.equal(projectDirectorHistory(campaigns(), { filter: "BLOCKERS" }).total, 1);
  assert.equal(projectDirectorHistory(campaigns(), { filter: "VERIFICATION" }).total, 1);
  assert.equal(projectDirectorHistory(campaigns(), { workspaceKey: "SAIPEN" }).total, 3);
  assert.equal(projectDirectorHistory(campaigns(), { filter: "RESOURCE" }).total, 0);
});

test("R8: adaptHostDirectorHistoryPage preserves full NDJSON store pagination beyond 100 events", () => {
  const adapted = adaptHostDirectorHistoryPage({
    entries: [
      {
        eventId: "ev-500",
        eventSequence: 500,
        at: "2026-11-24T05:00:00.000Z",
        campaignId: "ap-1",
        workspaceKey: "ZAICODE",
        project: "ZAICODE",
        kind: "JOB_TERMINAL",
        state: "AUDITING",
        stage: "W2",
        modelIdentity: "provider/model",
        jobId: "job-500",
        evidence: ["auditRun run-500"],
        ticketId: "T-619",
        artifactRef: null,
      },
    ],
    total: 1250,
    page: 25,
    pageSize: 20,
    pageCount: 63,
    cursor: "idx:480",
    nextCursor: "idx:500",
    prevCursor: "idx:460",
    hasMoreOlder: true,
    hasMoreNewer: true,
    source: "ndjson_durable",
  });
  assert.equal(adapted.total, 1250);
  assert.equal(adapted.page, 25);
  assert.equal(adapted.pageCount, 63);
  assert.equal(adapted.entries[0]!.eventId, "ev-500");
  assert.equal(adapted.entries[0]!.jobId, "job-500");
  assert.equal(adapted.source, "ndjson_durable");
});

test("no events yields one empty page, never a fabricated entry", () => {
  const result = projectDirectorHistory([{ autopilotId: "ap-0" } as any]);
  assert.equal(result.total, 0);
  assert.equal(result.pageCount, 1);
  assert.deepEqual(result.entries, []);
});
