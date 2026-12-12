import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ZaicodeQualityPolicySnapshot } from "@zcode/shared";
import {
  createZaicodeQualityMirror,
  type ZaicodeQualityMirrorOptions,
  type ZaicodeQualityMirrorPayload,
} from "../src/zcode-agent/zaicodeQualityMirror.js";

/**
 * T-813: REV OFF lived only in the host's audit layer, so the CLI's quality gate
 * kept spawning an "Independent quality challenge" reviewer. The host now
 * mirrors the switch per workspace with the quality policy, before session work
 * and before every send, pushing only a change.
 */

const POLICY: ZaicodeQualityPolicySnapshot = {
  version: 1,
  global: { level: "QUALITY_MAX", budgetHours: 24 },
  projects: {},
  sessions: {},
  tasks: {},
};

function harness(overrides: Partial<ZaicodeQualityMirrorOptions> = {}) {
  const pushes: ZaicodeQualityMirrorPayload[] = [];
  const errors: string[] = [];
  const reviewer = { on: true as boolean | undefined };
  const mirror = createZaicodeQualityMirror({
    resolveIndependentReview: async () => reviewer.on,
    onReadError: (key) => errors.push(`read:${key}`),
    onPushError: (key) => errors.push(`push:${key}`),
    ...overrides,
  });
  const push = async (payload: ZaicodeQualityMirrorPayload) => {
    pushes.push(payload);
  };
  return { mirror, pushes, errors, reviewer, push };
}

test("T813-M1: REV OFF reaches the CLI on the next sync, and only a change is pushed", async () => {
  const h = harness();
  await h.mirror.sync("ws", h.push);
  await h.mirror.sync("ws", h.push);
  assert.deepEqual(h.pushes, [{ policy: null, independentReview: true }], "an unchanged switch is not re-pushed");

  h.reviewer.on = false;
  await h.mirror.sync("ws", h.push);
  assert.deepEqual(h.pushes.at(-1), { policy: null, independentReview: false });
  assert.equal(h.pushes.length, 2);
});

test("T813-M2: workspaces are mirrored separately, and forget re-pushes to a fresh CLI", async () => {
  const h = harness({ resolvePolicy: async () => POLICY });
  await h.mirror.sync("a", h.push);
  await h.mirror.sync("b", h.push);
  assert.equal(h.pushes.length, 2);
  h.mirror.forget("a");
  await h.mirror.sync("a", h.push);
  assert.equal(h.pushes.length, 3);
  assert.deepEqual(h.pushes[2], { policy: POLICY, independentReview: true });
});

test("T813-M3: nothing known means no push, as before T-813", async () => {
  const h = harness({ resolveIndependentReview: async () => undefined, resolvePolicy: async () => null });
  await h.mirror.sync("ws", h.push);
  assert.deepEqual(h.pushes, []);
  const none = createZaicodeQualityMirror({ onReadError: () => {}, onPushError: () => {} });
  await none.sync("ws", h.push);
  assert.deepEqual(h.pushes, []);
});

test("T813-M4: a failed push is retried on the next sync; a failed read pushes nothing", async () => {
  const h = harness();
  let fail = true;
  const flaky = async (payload: ZaicodeQualityMirrorPayload) => {
    if (fail) throw new Error("down");
    h.pushes.push(payload);
  };
  await h.mirror.sync("ws", flaky);
  fail = false;
  await h.mirror.sync("ws", flaky);
  assert.deepEqual(h.errors, ["push:ws"]);
  assert.equal(h.pushes.length, 1);

  const broken = harness({ resolveIndependentReview: async () => { throw new Error("disk"); } });
  await broken.mirror.sync("ws", broken.push);
  assert.deepEqual(broken.pushes, []);
  assert.deepEqual(broken.errors, ["read:ws"]);
});

test("T813-M5: the agent service syncs before every send, and the host wires REV", () => {
  const service = readFileSync(new URL("../src/zcode-agent/zcodeAgentService.ts", import.meta.url), "utf8");
  const send = service.slice(service.indexOf("async sendPrompt(params: ZCodeAgentSendPromptParams)"));
  assert.match(send.slice(0, 400), /await syncQualityMirror\(client, params\);/);
  const node = readFileSync(new URL("../src/node.ts", import.meta.url), "utf8");
  assert.match(node, /zaicodeAuditService\.reviewerPolicy\(workspaceKey\)\.mode !== "off"/);
  assert.match(node, /setReviewerPolicyListener\(\(\) => void zcodeAgentService\.syncIndependentReview\(\)\)/);
});
