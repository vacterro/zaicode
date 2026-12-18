import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { observeSaipenMissionForProject } from "../src/zaicode/zaicodeDirectorSaipenIntegration.js";
import type { ZaicodeSaipenMissionSnapshot } from "../src/zaicode/zaicodeSaipenMissionFormat.js";
import type { ReadSaipenMissionOptions } from "../src/zaicode/zaicodeSaipenMissionFormat.js";

/**
 * SAIPEN 0.0.1 step (c)/(b): the Director's SAIPEN observation calls the
 * production hook adapter (`zaicodeSaipen0Hook`) for a `.saipen/` project:
 * the SessionStart `saipen hook claude` answer is the session brief and is
 * attached to the mission snapshot the Director context is built from.
 */
function governedSnapshot(): ZaicodeSaipenMissionSnapshot {
  return {
    governed: true,
    ok: true,
    projectIdentity: "C:/p",
    projectRoot: "C:/p",
    runtime: null,
    missionCard: {
      schema: 0,
      project_root: "C:/p",
      ticket_id: "g1",
      phase: "open",
      objective: "Port the widget",
      verify: "",
      source_receipts: [],
      write_scope: [],
      write_ownership: { exclusive: true, conflict_count: 0, conflicts: [], owner_id: "saipen.v1", rejected_paths: [] },
      guidance: { selected: [], selected_count: 0, catalog_count: 0, selected_bytes: 0, catalog_bytes: 0, bytes_saved: 0 },
      completion_proof: { tier: "saipen.v1", required_checks: [] },
      toolchain_preflight: { ready: true, tools: {}, missing: [] },
    },
    autonomy: null,
    authority: null,
    ticketStates: {},
    telemetry: { durationMs: 1, payloadBytes: 1, cacheHit: false },
  };
}

function inputFor(projectPath: string, brief: (p: string) => Promise<string | null>) {
  return {
    readSaipenMission: async (_ws: string, _opts?: ReadSaipenMissionOptions) => governedSnapshot(),
    bounded: async <T,>(_label: string, work: Promise<T>) => work,
    leases: { activeScopesForWorkspace: () => ({}) },
    telemetry: { recordMissionPreparation: () => undefined },
    campaign: { autopilotId: "ap-1" },
    project: { workspaceKey: "ws-1", workspacePath: projectPath, currentGoalSummary: "", projectName: "Fixture" },
    at: "2026-12-16T00:00:00.000Z",
    saipen0SessionBrief: brief,
  };
}

test("observeSaipenMissionForProject attaches the 0.x SessionStart hook brief to the mission snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-saipen0-brief-"));
  mkdirSync(join(dir, ".saipen"), { recursive: true });
  writeFileSync(join(dir, ".saipen", "format"), "saipen-rebirth 1\n");
  try {
    const asked: string[] = [];
    const snapshot = await observeSaipenMissionForProject(
      inputFor(dir, async (p) => {
        asked.push(p);
        return "# SAIPEN 0.0.1 | project\nGoal: Port the widget\nNext: wire the lexer";
      }) as never,
    );
    assert.deepEqual(asked, [dir], "the 0.x hook bridge was called for the project");
    assert.match(snapshot?.brief ?? "", /SAIPEN 0\.0\.1/);
    const rendered = (await import("../src/zaicode/zaicodeSaipenMissionFormat.js")).formatCompactSaipenMissionContext(snapshot);
    assert.match(rendered, /SAIPEN session brief: # SAIPEN 0\.0\.1/);
    assert.match(rendered, /wire the lexer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a project without a marked .saipen/ is left alone: no 0.x hook call, no brief", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-saipen0-brief-none-"));
  try {
    const asked: string[] = [];
    const snapshot = await observeSaipenMissionForProject(
      inputFor(dir, async (p) => {
        asked.push(p);
        return "# brief";
      }) as never,
    );
    assert.deepEqual(asked, []);
    assert.equal(snapshot?.brief, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
