// T-620 / SRC-457 §10-§11: the two Director invariants this ticket still owed.
//
// §10  concurrent CREATE_ELIGIBLE resolutions must not create two MAIN sessions.
// §11  a live-stream cursor page must be forward-only: a backlog larger than
//      `limit` drains oldest-first instead of silently dropping its head.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ZaicodeDirectorConfig, ZaicodeDirectorLifecycleRecord } from "@zcode/shared";
import { ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION } from "@zcode/shared";
import { createSingleFlight } from "../src/zaicode/singleFlight.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";

function directorConfig(workspaceKey: string, workspacePath: string, projectName: string): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/director-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [{ workspaceKey, workspacePath, projectName, watching: true, acceptanceCriteria: "all green" }],
    budgets: {
      auditDepth: "deep",
      maxConcurrency: 2,
      maxIterations: null,
      maxModelCalls: 24,
      costCeiling: null,
    },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("R10: two concurrent creations for one workspace share ONE start, then a later call starts fresh", async () => {
  const flight = createSingleFlight<string, string>();
  let starts = 0;
  let release: (value: string) => void = () => undefined;
  const gate = new Promise<string>((resolve) => {
    release = resolve;
  });

  const first = flight.run("/ws/alpha", () => {
    starts += 1;
    return gate;
  });
  const second = flight.run("/ws/alpha", async () => {
    starts += 1;
    return "duplicate";
  });
  // A different workspace is never joined to this one.
  const other = flight.run("/ws/beta", async () => "beta-session");

  assert.equal(flight.size(), 2);
  assert.equal(starts, 1, "the second resolution must join the in-flight creation");
  assert.equal(await other, "beta-session");

  release("session-alpha");
  assert.equal(await first, "session-alpha");
  assert.equal(await second, "session-alpha");
  assert.equal(starts, 1);
  assert.equal(flight.size(), 0, "the slot must be released once it settles");

  // Nothing is cached: a later request re-reads live state and starts again.
  assert.equal(await flight.run("/ws/alpha", async () => "session-next"), "session-next");
  assert.equal(starts, 1, "a fresh start must be its own operation, not a cached one");
});

test("R10: a rejected creation frees the slot so the retry is not joined to a dead promise", async () => {
  const flight = createSingleFlight<string, string>();
  await assert.rejects(
    flight.run("/ws/alpha", async () => {
      throw new Error("creation failed");
    }),
    /creation failed/,
  );
  assert.equal(flight.size(), 0);
  assert.equal(await flight.run("/ws/alpha", async () => "recovered"), "recovered");
});

test("R11: a cursor page drains a backlog larger than limit oldest-first and keeps sequence identity", async () => {
  const root = makeTempDir("zaicode-t620-stream-");
  try {
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => root });
    const service = new ZaicodeAuditAutopilotService({
      store,
      audit: {
        generate: async () => null,
        work: async () => null,
        retry: async () => null,
        cancel: async () => null,
        getCampaign: async () => null,
        readReport: async () => null,
        fixWithSaipen: async () => null,
        sourceIdentityOf: async () => "head-1",
        settle: async () => undefined,
      },
      jobs: { get: async () => null },
      readGrant: async () => ({
        granted: true,
        detail: "ok",
        grant: { mode: "UNTIL_CLEAN", limit: null, used: 0, expiresAt: null, checkpointDue: false },
      }),
      readLayer: async () => ({
        exists: false,
        closed: false,
        changed: false,
        sourceIdentity: "head-1",
        detail: "none",
      }),
    });

    const campaign = await service.start({
      operatorActionId: "op-t620-1",
      mode: "UNTIL_CLEAN",
      maxIterations: null,
      projects: [{ workspaceKey: "wk-alpha", workspacePath: "/alpha", projectName: "Alpha" }],
      directorConfig: directorConfig("wk-alpha", "/alpha", "Alpha"),
    });

    const TOTAL = 200;
    const baseMs = Date.parse("2026-11-24T00:00:00.000Z");
    for (let i = 1; i <= TOTAL; i += 1) {
      const record: ZaicodeDirectorLifecycleRecord = {
        id: `ev-${String(i).padStart(4, "0")}`,
        at: new Date(baseMs + i * 1000).toISOString(),
        kind: "JOB_TERMINAL",
        key: `k-${i}`,
        project: "Alpha",
        workspaceKey: "wk-alpha",
        state: "AUDITING",
        stage: null,
        sourceHead: `head-${i}`,
        modelIdentity: null,
        policyFingerprint: "fp-1",
        evidence: [`seq ${i}`],
      };
      store.appendDirectorEvent!(campaign.autopilotId, record);
    }

    // Initial read: the bounded recent window LIVE shows (newest first page).
    const initial = await service.listDirectorLiveEvents({ autopilotId: campaign.autopilotId, limit: 50 });
    assert.equal(initial.length, 50);
    assert.equal(initial.at(-1)!.eventId, "ev-0200");

    const full = await service.listDirectorLiveEvents({ autopilotId: campaign.autopilotId, limit: 300 });
    assert.equal(full.length, TOTAL);
    const seqByIdentity = new Map(full.map((event) => [event.eventId, event.eventSequence]));
    assert.equal(new Set(full.map((event) => event.eventSequence)).size, TOTAL, "one event id, one sequence");

    // Cursor just after record #5: the next page must be #6..#25, NEVER the newest 20.
    const cursor = seqByIdentity.get("ev-0005")!;
    const page = await service.listDirectorLiveEvents({
      autopilotId: campaign.autopilotId,
      limit: 20,
      afterSequence: cursor,
    });
    assert.equal(page.length, 20);
    assert.equal(page[0]!.eventId, "ev-0006");
    assert.equal(page.at(-1)!.eventId, "ev-0025");

    // Following pages continue without gaps or renumbering.
    const next = await service.listDirectorLiveEvents({
      autopilotId: campaign.autopilotId,
      limit: 20,
      afterSequence: page.at(-1)!.eventSequence,
    });
    assert.equal(next[0]!.eventId, "ev-0026");
    for (const event of [...page, ...next]) {
      assert.equal(event.eventSequence, seqByIdentity.get(event.eventId), "history keeps its sequence");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
