import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ZaicodeStatsRepo, type ZaicodeStatsEventRow } from "../src/zaicode/zaicodeStatsRepo.js";
import { ZaicodeOptimizationService } from "../src/zaicode/zaicodeOptimizationService.js";

// SRC-610:R012 (audit H6): optimAIzr filters and windows in SQL, not over the whole table in JS.

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function row(id: string, partial: Partial<ZaicodeStatsEventRow>): ZaicodeStatsEventRow {
  return {
    id, source: "agent-db", kind: "model.request", at: NOW - DAY, startedAt: null, durationMs: 1000,
    project: "/a", sessionId: "s1", jobId: null, agent: null, engine: null, provider: "anthropic",
    model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 0, totalTokens: 15, result: "completed", failure: null, retryOf: null,
    ...partial,
  } as ZaicodeStatsEventRow;
}

async function withRepo(run: (repo: ZaicodeStatsRepo) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-src610-opt-"));
  const repo = new ZaicodeStatsRepo(join(dir, "tasks-index.sqlite"));
  try {
    await repo.ensureReady();
    repo.insertEvents([
      row("today-a1", { at: NOW - 60_000 }),
      row("today-a2", { at: NOW - 120_000, sessionId: "s2" }),
      row("week-a", { at: NOW - 5 * DAY }),
      row("old-a", { at: NOW - 40 * DAY }),
      row("today-b", { at: NOW - 60_000, project: "/b", sessionId: "s9" }),
      row("job-a", { at: NOW - 60_000, kind: "job.finished" }),
    ], NOW);
    await run(repo);
  } finally {
    repo.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

test("SRC-610:R012 modelRequests filters kind, project, session and window in SQLite", async () => {
  await withRepo(async (repo) => {
    const ids = (rows: ZaicodeStatsEventRow[]) => rows.map((r) => r.id).sort();
    assert.deepEqual(ids(repo.modelRequests({})), ["old-a", "today-a1", "today-a2", "today-b", "week-a"]);
    assert.deepEqual(ids(repo.modelRequests({ project: "/a", since: NOW - DAY })), ["today-a1", "today-a2"]);
    assert.deepEqual(ids(repo.modelRequests({ project: "/a", sessionId: "s2" })), ["today-a2"]);
    assert.deepEqual(ids(repo.modelRequests({ project: "/a", since: NOW - 7 * DAY })), ["today-a1", "today-a2", "week-a"]);
  });
});

test("SRC-610:R012 the Usage period bounds the summary; findings keep the whole scoped history", async () => {
  await withRepo(async (repo) => {
    let fullScans = 0;
    const all = repo.all.bind(repo);
    repo.all = () => { fullScans += 1; return all(); };
    const service = new ZaicodeOptimizationService({ repo, now: () => NOW });
    const today = await service.getSummary({ project: "/a", days: 1 });
    assert.equal(today.calls, 2, "only the last day's requests of /a");
    const month = await service.getSummary({ project: "/a", days: 30 });
    assert.equal(month.calls, 3);
    const all60 = await service.getSummary({ project: null, days: 60 });
    assert.equal(all60.calls, 5);
    await service.getFindings({ project: "/a" });
    assert.equal(fullScans, 0, "no Usage read maps the whole table");
  });
});

test("SRC-610:R012 the service source no longer filters the full table in JavaScript", () => {
  const source = readFileSync(new URL("../src/zaicode/zaicodeOptimizationService.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /repo\.all\(\)/);
  assert.match(source, /repo\.modelRequests\(/);
});
