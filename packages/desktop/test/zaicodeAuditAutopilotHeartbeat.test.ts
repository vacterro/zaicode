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
  projects: { state: string; executorWait: unknown; campaignId?: string | null }[];
}

function harness(
  rows: Row[],
  options: {
    stepGate?: Promise<void>;
    missing?: boolean;
    /** T-637: a step that never settles, per campaign. */
    hang?: (autopilotId: string) => boolean;
    /** T-686: a gate for ONE campaign, so a sibling can be observed overtaking it. */
    gateFor?: (autopilotId: string) => Promise<void> | undefined;
    stepTimeoutMs?: number;
  } = {},
) {
  const steps: string[] = [];
  const campaigns = rows.map((row) => ({ ...row }));
  const autopilots = {
    list: async () => campaigns,
    step: async (autopilotId: string) => {
      steps.push(autopilotId);
      if (options.hang?.(autopilotId)) return new Promise<null>(() => {});
      const ownGate = options.gateFor?.(autopilotId);
      if (ownGate) await ownGate;
      else if (options.stepGate) await options.stepGate;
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
    ...(options.stepTimeoutMs !== undefined ? { stepTimeoutMs: options.stepTimeoutMs } : {}),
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

// T-637: measured in the packaged Director — one step that never settled kept
// the single-flight flag set, so a project waiting on its executor was never
// observed again (zero checks over 150 s). A subsequent waiting campaign must
// still be stepped in the same pass, and the clock must stay alive.
test("9. a hung campaign step cannot wedge the clock for the other campaigns", async () => {
  const h = harness([waiting("hung"), waiting("alive")], {
    hang: (id) => id === "hung",
    stepTimeoutMs: 20,
  });
  await h.heartbeat.tick();
  assert.deepEqual(h.steps, ["hung", "alive"], "the pass moves on after the deadline");
  assert.equal(h.warnings.length, 1, "the wedge is reported, not silent");
  assert.match(h.warnings[0] ?? "", /hung/);
  await h.heartbeat.tick();
  assert.deepEqual(h.steps, ["hung", "alive", "hung", "alive"], "the next tick still runs");
});

// T-686 / F07: a RUNNING lane whose iteration is still OPEN settles through a
// terminal job event. When that event is lost nothing else wakes it, so the
// iteration stays open forever behind an activity indicator. The reconciliation
// clock is the fallback for exactly that case.
test("10. a RUNNING lane with an open iteration is reconciled instead of ignored", async () => {
  const open: Row = {
    autopilotId: "open",
    state: "RUNNING",
    projects: [{ state: "RUNNING", executorWait: null, campaignId: "c1" }],
  };
  const h = harness([open]);
  await h.heartbeat.tick();
  assert.deepEqual(h.steps, ["open"]);
});

// T-686 / F15: an authority wait is temporary. A renewed grant must resume the
// lane on its own rather than waiting for a manual click.
test("11. a lane waiting for authority is woken so a renewed grant resumes it", async () => {
  const auth: Row = {
    autopilotId: "auth",
    state: "WAITING_AUTHORIZATION",
    projects: [{ state: "WAITING_AUTHORIZATION", executorWait: null }],
  };
  const h = harness([auth]);
  await h.heartbeat.tick();
  assert.deepEqual(h.steps, ["auth"]);
});

// T-686 / F14+F16: the pass used to be serialised by ONE flag, so a slow
// campaign delayed every later campaign for its whole deadline. A sibling must
// start while the slow one is still in flight.
test("12. a slow campaign does not delay its siblings in the same pass", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness([waiting("slow"), waiting("fast")], {
    gateFor: (id) => (id === "slow" ? gate : undefined),
    stepTimeoutMs: 5_000,
  });
  const pass = h.heartbeat.tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(h.steps.includes("fast"), "the sibling started while the slow campaign was still in flight");
  release();
  await pass;
  assert.deepEqual([...h.steps].sort(), ["fast", "slow"]);
});

// T-686: the same campaign must never be stepped twice at once, however many
// passes overlap; duplicate steps mean duplicate dispatches.
test("13. overlapping passes still step each campaign once", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness([waiting("w"), waiting("other")], { gateFor: () => gate, stepTimeoutMs: 5_000 });
  const first = h.heartbeat.tick();
  const second = h.heartbeat.tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  await Promise.all([first, second]);
  assert.deepEqual([...h.steps].sort(), ["other", "w"], "each campaign was stepped exactly once");
});
