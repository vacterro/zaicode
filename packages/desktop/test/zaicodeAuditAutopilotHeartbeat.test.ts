import assert from "node:assert/strict";
import test from "node:test";
import { IZaicodeAuditAutopilotService } from "@zcode/services";
import type { ServiceCollection } from "@zcode/services";
import { createZaicodeAuditAutopilotHeartbeat } from "../src/host/zaicodeAuditAutopilotHeartbeat.js";

/**
 * The A3 autopilot's one clock.
 *
 * A campaign waiting on an executor in another harness produces no local event
 * at all, so without this it would wait until somebody opened the window. What
 * must hold: the clock only ever calls the same `step()` the terminal-outcome
 * path calls, it wakes waiting campaigns and skips settled ones, its startup
 * pass also resumes an iteration a shutdown left open, and a pass never
 * overlaps itself.
 */

interface Row {
  autopilotId: string;
  state: string;
  projects: { state: string; executorWait: unknown }[];
}

function harness(rows: Row[], options: { stepGate?: Promise<void>; missing?: boolean } = {}) {
  const steps: string[] = [];
  const campaigns = rows.map((row) => ({ ...row }));
  const autopilots = {
    list: async () => campaigns,
    step: async (autopilotId: string) => {
      steps.push(autopilotId);
      if (options.stepGate) await options.stepGate;
      return null;
    },
  };
  const services = {
    getOptional: (descriptor: { channelName: string }) =>
      descriptor.channelName === IZaicodeAuditAutopilotService.channelName
        ? options.missing
          ? null
          : autopilots
        : null,
  } as unknown as ServiceCollection;
  const warnings: string[] = [];
  const heartbeat = createZaicodeAuditAutopilotHeartbeat({
    services: () => services,
    logWarn: (message) => warnings.push(message),
  });
  return { heartbeat, steps, warnings };
}

const waiting = (autopilotId: string): Row => ({
  autopilotId,
  state: "WAITING_EXECUTOR",
  projects: [{ state: "WAITING_EXECUTOR", executorWait: { layerRel: "audit/1.md" } }],
});

const running = (autopilotId: string): Row => ({
  autopilotId,
  state: "RUNNING",
  projects: [{ state: "RUNNING", executorWait: null }],
});

test("1. an ordinary pass wakes only the campaigns that are waiting", async () => {
  const h = harness([waiting("w"), running("r")]);
  await h.heartbeat.tick();
  assert.deepEqual(h.steps, ["w"], "a running campaign has its own event; the clock must not race it");
});

test("2. the startup pass also resumes an iteration a shutdown left open", async () => {
  const h = harness([waiting("w"), running("r")]);
  await h.heartbeat.tick({ waitingOnly: false });
  assert.deepEqual(h.steps, ["w", "r"], "a lost terminal event is recovered by the same step()");
});

test("3. a paused or stopped campaign is never woken by the clock", async () => {
  const paused: Row = { autopilotId: "p", state: "PAUSED", projects: [{ state: "RUNNING", executorWait: null }] };
  const stopped: Row = { autopilotId: "s", state: "STOPPED", projects: [{ state: "RUNNING", executorWait: null }] };
  const h = harness([paused, stopped]);
  await h.heartbeat.tick({ waitingOnly: false });
  assert.deepEqual(h.steps, [], "a manual pause stays paused across a restart");
});

test("4. a campaign whose project is no longer waiting is left alone", async () => {
  const settled: Row = {
    autopilotId: "settled",
    state: "RUNNING",
    projects: [{ state: "RUNNING", executorWait: null }],
  };
  const h = harness([settled]);
  await h.heartbeat.tick();
  assert.deepEqual(h.steps, []);
});

test("5. one slow pass blocks the next instead of stacking launcher calls", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness([waiting("w")], { stepGate: gate });
  const first = h.heartbeat.tick();
  const second = h.heartbeat.tick();
  await second;
  assert.deepEqual(h.steps, ["w"], "the overlapping pass returned without doing more work");
  release();
  await first;
  assert.deepEqual(h.steps, ["w"]);
});

test("6. a host with no autopilot service is a quiet no-op", async () => {
  const h = harness([waiting("w")], { missing: true });
  await h.heartbeat.tick({ waitingOnly: false });
  assert.deepEqual(h.steps, []);
  assert.deepEqual(h.warnings, []);
});

test("7. start is idempotent: two starts share one timer", async (t) => {
  const h = harness([waiting("w")]);
  t.after(() => h.heartbeat.stop());
  h.heartbeat.start();
  h.heartbeat.start();
  // The startup pass ran twice only if `start` installed a second clock; wait
  // for one microtask flush and count.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.steps.filter((id) => id === "w").length, 1);
});
