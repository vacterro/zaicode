import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zaicodeAuditAutopilotNewCampaign } from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";

/**
 * SAIHANDOFF-7 §5 (T-686): a step request that arrives while a pass is in
 * flight in a window with no landing-drain wake must not wait for the
 * heartbeat. Exactly one follow-up pass is recorded and served when the
 * current pass lands -- never an unbounded drain loop.
 */

const NOW = "2026-12-02T12:00:00.000Z";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };

function makeCountingHarness(rootDir: string) {
  const inner = createZaicodeAuditAutopilotStore({ rootDir: () => rootDir });
  const counters = { passes: 0 };
  let gate: Promise<void> | null = null;
  const store = {
    ...inner,
    withCampaign<T>(autopilotId: string, run: () => Promise<T> | T): Promise<T> {
      counters.passes += 1;
      return gate
        ? gate.then(() => inner.withCampaign(autopilotId, run))
        : inner.withCampaign(autopilotId, run);
    },
  } as typeof inner;
  const service = new ZaicodeAuditAutopilotService({
    store,
    now: () => new Date(NOW),
    audit: {
      async settle() {},
      async generate() { return null as never; },
      async work() { return null as never; },
      async getCampaign() { return null as never; },
      async cancel() { return null as never; },
      async retry() { return null as never; },
      async fixWithSaipen() { return null as never; },
      async readReport() { return null; },
      async sourceIdentityOf() { return "sha256:rev-A"; },
    },
    jobs: { async get() { return null; } },
    readGrant: async () => ({ granted: false, detail: "not needed: paused campaign never dispatches" }),
    readLayer: async (_path, _rel, sourceIdentity, at) => ({
      phase: "working", sourceIdentity, detail: "working", at,
    }),
  } satisfies ZaicodeAuditAutopilotDeps);
  return {
    store,
    service,
    counters,
    blockPasses() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      return () => { gate = null; release(); };
    },
  };
}

async function flush(times = 4): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

test("L1. SAIHANDOFF-7 §5: a request during an unwakeable in-flight pass is served by one follow-up pass", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-landing-s1-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeCountingHarness(rootDir);
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-paused",
    operatorActionId: "op-paused",
    mode: "BOUNDED",
    maxIterations: 1,
    projects: [WORKSPACE],
    now: NOW,
  });
  campaign.state = "PAUSED";
  h.store.save(campaign);

  const release = h.blockPasses();
  const first = h.service.step("ap-paused");
  // The pass is blocked inside the campaign lock, before any landing drain can
  // register a wake. This request finds the in-flight promise and no wake.
  const second = h.service.step("ap-paused");
  assert.equal(second, first, "the caller joins the one in-flight pass");
  assert.equal(h.counters.passes, 1);
  release();
  await Promise.all([first, second]);
  await flush();
  assert.equal(h.counters.passes, 2, "exactly one follow-up pass served the dropped request");
  await flush();
  assert.equal(h.counters.passes, 2, "the follow-up never becomes an unbounded drain loop");
});

test("L2. SAIHANDOFF-7 §5: repeated requests during the same pass coalesce into one follow-up", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-landing-s2-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeCountingHarness(rootDir);
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-paused",
    operatorActionId: "op-paused",
    mode: "BOUNDED",
    maxIterations: 1,
    projects: [WORKSPACE],
    now: NOW,
  });
  campaign.state = "PAUSED";
  h.store.save(campaign);

  const release = h.blockPasses();
  const first = h.service.step("ap-paused");
  h.service.step("ap-paused");
  h.service.step("ap-paused");
  h.service.step("ap-paused");
  release();
  await first;
  await flush();
  assert.equal(h.counters.passes, 2, "four requests during one pass still produce ONE follow-up");
  await flush();
  assert.equal(h.counters.passes, 2);
});

test("L3. SAIHANDOFF-7 §5: an idle scheduler starts a normal pass without any follow-up", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-landing-s3-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeCountingHarness(rootDir);
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-paused",
    operatorActionId: "op-paused",
    mode: "BOUNDED",
    maxIterations: 1,
    projects: [WORKSPACE],
    now: NOW,
  });
  campaign.state = "PAUSED";
  h.store.save(campaign);

  await h.service.step("ap-paused");
  await flush();
  assert.equal(h.counters.passes, 1, "one ordinary pass, no phantom follow-up");
});
