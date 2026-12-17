import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeJob } from "@zcode/shared";
import { isZaicodeJobAutoRecoverable } from "../src/zaicode/zaicodeJobRecovery.js";

const NOW = 1_760_000_000_000;
const blocked = (attempt: number, error: string, age: number, ran?: number) =>
  ({ status: "blocked", attempt, error, updatedAt: NOW - age, ...(ran === undefined ? {} : { startedAt: NOW - age - ran }) }) as unknown as ZaicodeJob;
const MIN = 60_000;

test("T52: one restart resumes at once; a job interrupted again and again backs off instead of looping", () => {
  assert.equal(isZaicodeJobAutoRecoverable(blocked(1, "interrupted_by_restart", 0), NOW), true);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(2, "interrupted_by_shutdown", 30_000), NOW), true);
  // A run that keeps dying with the app waits longer each time, never more than an hour, and never stops for good.
  assert.equal(isZaicodeJobAutoRecoverable(blocked(4, "interrupted_by_restart", 60_000), NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(4, "interrupted_by_restart", 120_000), NOW), true);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(40, "interrupted_by_restart", 3_599_000), NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(40, "interrupted_by_restart", 3_600_000), NOW), true);
});

test("T52: provider failures back off by kind and a Director job is never the queue's to recover", () => {
  assert.equal(isZaicodeJobAutoRecoverable(blocked(1, "recoverable: HTTP 503 upstream", 30_000), NOW), true);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(1, "recoverable: HTTP 429 insufficient_quota", 30_000), NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(1, "recoverable: HTTP 429 insufficient_quota", 300_000), NOW), true);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(1, "validation failure", 86_400_000), NOW), false);
  const director = { ...blocked(1, "interrupted_by_restart", 0), auditMetadata: { directorMirror: true } } as ZaicodeJob;
  assert.equal(isZaicodeJobAutoRecoverable(director, NOW), false);
});

test("T52: a failure loop is told from work that made progress", () => {
  const outage = "recoverable: HTTP 503 upstream";
  // Ten minutes of work, then an outage: the base delay only, whatever the run count.
  assert.equal(isZaicodeJobAutoRecoverable(blocked(9, outage, 30_000, 10 * MIN), NOW), true);
  // Dying five seconds in, again and again: no progress, so it backs off, at most 8x the base.
  assert.equal(isZaicodeJobAutoRecoverable(blocked(9, outage, 3 * MIN, 5_000), NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(9, outage, 4 * MIN, 5_000), NOW), true);
  const quota = "recoverable: HTTP 429 insufficient_quota";
  assert.equal(isZaicodeJobAutoRecoverable(blocked(9, quota, 39 * MIN, 5_000), NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(9, quota, 40 * MIN, 5_000), NOW), true);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(9, quota, 5 * MIN, 10 * MIN), NOW), true);
  // A graceful exit after real work resumes at once; one that came seconds after the start does not.
  assert.equal(isZaicodeJobAutoRecoverable(blocked(6, "interrupted_by_shutdown", 0, 10 * MIN), NOW), true);
  assert.equal(isZaicodeJobAutoRecoverable(blocked(6, "interrupted_by_shutdown", 0, 5_000), NOW), false);
  // A reclaimed run's duration ends at the reclaim, not at its death: it proves no progress.
  assert.equal(isZaicodeJobAutoRecoverable(blocked(6, "interrupted_by_restart", 0, 10 * MIN), NOW), false);
});
