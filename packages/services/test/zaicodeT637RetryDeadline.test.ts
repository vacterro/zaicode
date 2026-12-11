import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ZaicodeAuditAutopilotCampaign } from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotAuditPort,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { DeadlineExceededError, withDeadline } from "../src/zaicode/asyncDeadline.js";

// T-637: the packaged Director froze because one awaited audit retry never
// answered; the single-flight step then never settled and a WAITING_EXECUTOR
// sibling was never observed. The retry now has a deadline and reports it.

test("T637: withDeadline rejects with a labelled error and leaves a fast answer alone", async () => {
  await assert.rejects(
    () => withDeadline(new Promise(() => {}), 15, "fixture retry"),
    (error: unknown) =>
      error instanceof DeadlineExceededError && /fixture retry/.test(error.message),
  );
  assert.equal(await withDeadline(Promise.resolve(7), 15, "fast"), 7);
});

function service(deps: Partial<ZaicodAutopilotDepsLike>) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t637-"));
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => root });
  const merged = {
    store,
    audit: {
      getCampaign: async () => ({
        campaignId: "audit-1",
        status: "blocked",
        waves: [{ waveId: "core", rejectReason: "missing done marker" }],
      }),
      retry: async () => new Promise(() => {}),
      settle: async () => undefined,
    },
    jobs: { get: async () => null },
    readGrant: async () => ({ granted: false, detail: "no grant" }),
    readLayer: async (_p: string, _r: string, sourceIdentity: string, at: string) => ({
      phase: "unknown" as const,
      sourceIdentity,
      detail: "fixture",
      at,
    }),
    now: () => new Date("2026-11-26T00:00:00.000Z"),
    retryTimeoutMs: 25,
    ...deps,
  } as unknown as ZaicodeAuditAutopilotDeps;
  return { service: new ZaicodeAuditAutopilotService(merged), store, root };
}

type ZaicodAutopilotDepsLike = Record<string, unknown>;

test("T637: a rejected-report retry that never answers returns a prompt refusal", async (t) => {
  const h = service({});
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const started = await h.service.start({
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
  });
  // Put the project in the exact state retryRejectedAudit re-opens.
  await h.store.withCampaign(started.autopilotId, () => {
    const campaign = h.store.load(started.autopilotId) as ZaicodeAuditAutopilotCampaign;
    const project = campaign.projects[0]!;
    project.state = "BLOCKED";
    project.stop = { by: "blocked", code: "AUDIT_INCOMPLETE", reason: "fixture", at: campaign.updatedAt };
    project.iterations = [
      {
        ...(project.iterations[0] ?? {}),
        campaignId: "audit-1",
        runId: "run-1",
        iteration: 1,
        outcome: "open",
      },
    ] as never;
    (h.service as unknown as { commit(c: ZaicodeAuditAutopilotCampaign, at: string): void }).commit(
      campaign,
      campaign.updatedAt,
    );
  });
  const began = Date.now();
  const result = await h.service.retryRejectedAudit(started.autopilotId, "wk");
  const elapsed = Date.now() - began;
  assert.equal(result.recovered, false);
  assert.match(result.reason, /did not answer/);
  assert.ok(elapsed < 2_000, `the deadline releases the caller quickly (took ${elapsed}ms)`);
});
