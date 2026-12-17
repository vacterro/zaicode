import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeJob } from "@zcode/shared";
import { isZaicodeJobAutoRecoverable } from "../src/zaicode/zaicodeJobRecovery.js";

const NOW = 1_760_000_000_000;
const blocked = (attempt: number, error: string, age: number) =>
  ({ status: "blocked", attempt, error, updatedAt: NOW - age }) as unknown as ZaicodeJob;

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
