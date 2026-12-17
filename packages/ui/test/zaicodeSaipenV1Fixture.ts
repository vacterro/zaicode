import assert from "node:assert/strict";
import { parseSaipenV1, type SaipenV1Snapshot } from "@zcode/shared";

/** A `saipen json` (saipen.v1) answer for tests: goal g1, a checkpoint for it, six tasks. */
export const saipenV1Task = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `title ${id}`,
  status,
  priority: 2,
  after: [],
  waiting_on: [],
  accept: [],
  progress: null,
  blocked: null,
  evidence: null,
  session: null,
  created: "2026-12-17T00:00:00Z",
  updated: "2026-12-17T00:00:00Z",
  closed: null,
  body: "",
  ...extra,
});

export function saipenV1Fixture(overrides: Record<string, unknown> = {}): SaipenV1Snapshot {
  const parsed = parseSaipenV1(
    JSON.stringify({
      schema: "saipen.v1",
      version: "0.0.1",
      present: true,
      root: "V:/work/demo",
      store: "V:/work/demo/.saipen",
      layout: "canonical",
      goal: {
        id: "g1",
        status: "open",
        auto: true,
        objective: "Ship the composer strip\nsecond line",
        constraints: [],
        acceptance: [],
        blocked: null,
        closed: null,
        closed_by: null,
        evidence: null,
      },
      checkpoint: {
        goal: "g1",
        updated: "2026-12-17T00:30:27Z",
        head: "head line",
        next: "wire the style button",
        done: ["first", "second"],
        notes: [],
      },
      memory: [],
      checks_configured: [],
      evidence: { proof: [], problems: [] },
      inbox: { pending: ["h1"], taken: [] },
      tasks: [
        saipenV1Task("T1", "done"),
        saipenV1Task("T2", "active"),
        saipenV1Task("T3", "todo", { waiting_on: ["T2"] }),
        saipenV1Task("T4", "todo"),
        saipenV1Task("T5", "blocked", { blocked: "WAIT: operator decides" }),
        saipenV1Task("T6", "blocked", { blocked: "flaky build" }),
      ],
      task_order: ["T3", "T4"],
      style: null,
      ...overrides,
    }),
  );
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  return parsed.snapshot;
}

