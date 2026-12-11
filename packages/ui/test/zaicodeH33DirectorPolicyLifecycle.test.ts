import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { zaicodeAuditAutopilotNewCampaign } from "@zcode/shared";
import { zaicodeDirectorWatchingFor } from "../src/zaicode/zaicodeDirectorWatching.js";

function makeDirectorCampaign(overrides: Partial<ReturnType<typeof zaicodeAuditAutopilotNewCampaign>> = {}) {
  const base = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-h33-1",
    operatorActionId: "op-h33-1",
    mode: "UNTIL_CLEAN",
    directorConfig: {
      enabled: true,
      modelId: "new-provider/SAIFREN$enabled",
      mode: "UNTIL_CLEAN",
      policy: { kind: "default", version: "2.0.0" },
      modelPolicy: {
        projectModelIds: {},
        reasoningEffort: null,
        fallback: { mode: "fail_closed", modelId: null },
      },
      projects: [
        {
          workspaceKey: "V:/_BZ_REA",
          workspacePath: "V:/_BZ_REA",
          projectName: "_BZ_REA",
          watching: true,
          acceptanceCriteria: "",
        },
      ],
      budgets: {
        auditDepth: "deep",
        maxConcurrency: 1,
        maxIterations: null,
        maxModelCalls: null,
        costCeiling: null,
      },
      triggers: {
        onGoalVerifiedComplete: true,
        onTicketCompleted: true,
        onExecutorHandback: true,
        manualReaudit: true,
      },
    },
    projects: [{ workspaceKey: "V:/_BZ_REA", workspacePath: "V:/_BZ_REA", projectName: "_BZ_REA" }],
    now: "2026-12-06T00:00:00.000Z",
  });
  return { ...base, ...overrides };
}

test("Handoff 33 §5: newly admitted Director campaign shows DIRECTOR INITIALIZING, never misleading DIRECTOR WATCHING", () => {
  const campaign = makeDirectorCampaign();
  assert.equal(campaign.projects[0]?.directorLifecycle?.stage, "INITIALIZING");
  const watching = zaicodeDirectorWatchingFor([campaign], "V:/_BZ_REA");
  assert.ok(watching);
  assert.equal(watching.label, "DIRECTOR INITIALIZING");
  assert.notEqual(watching.label, "DIRECTOR WATCHING");
});

test("Handoff 33 §5/§6/D10: explicit MODEL_UNAVAILABLE, CHECKING_SOURCE failure, REQUESTING_DIRECTOR_DECISION and OBSERVING_EXECUTOR states surface truthfully", () => {
  const campaign = makeDirectorCampaign();
  const project = campaign.projects[0]!;

  project.directorLifecycle = {
    stage: "MODEL_UNAVAILABLE",
    detail: "Configured model new-provider/SAIFREN$enabled is unavailable",
    updatedAt: "2026-12-06T00:01:00.000Z",
    blockerCode: "MODEL_UNAVAILABLE",
  };
  let status = zaicodeDirectorWatchingFor([campaign], "V:/_BZ_REA");
  assert.equal(status?.kind, "BLOCKED");
  assert.equal(status?.label, "DIRECTOR MODEL UNAVAILABLE");

  project.directorLifecycle = {
    stage: "CHECKING_SOURCE",
    detail: "Source identity read timed out after 30s",
    updatedAt: "2026-12-06T00:01:30.000Z",
    blockerCode: "SOURCE_IDENTITY_UNAVAILABLE",
  };
  status = zaicodeDirectorWatchingFor([campaign], "V:/_BZ_REA");
  assert.equal(status?.kind, "BLOCKED");
  assert.equal(status?.label, "DIRECTOR SOURCE CHECK FAILED");

  project.directorLifecycle = {
    stage: "REQUESTING_DIRECTOR_DECISION",
    detail: "Requesting independent Director decision",
    updatedAt: "2026-12-06T00:02:00.000Z",
  };
  status = zaicodeDirectorWatchingFor([campaign], "V:/_BZ_REA");
  assert.equal(status?.label, "DIRECTOR DECIDING");

  project.directorLifecycle = {
    stage: "OBSERVING_EXECUTOR",
    detail: "Preserving active executor turn",
    updatedAt: "2026-12-06T00:02:30.000Z",
  };
  status = zaicodeDirectorWatchingFor([campaign], "V:/_BZ_REA");
  assert.equal(status?.label, "DIRECTOR OBSERVING");
});

test("Handoff 33 §2/§7: ZaicodeAIDirectorPage unifies per-project OFF toggle with Host setProjectAutopilotEnabled and service cancels queued oneshots", () => {
  const pageSrc = readFileSync(
    resolve(import.meta.dirname, "../src/zaicode/director/ZaicodeAIDirectorPage.tsx"),
    "utf8",
  );
  assert.match(pageSrc, /toggleProjectLiveSupervision/);
  assert.match(pageSrc, /autopilots\.setProjectAutopilotEnabled/);
  assert.match(pageSrc, /data-director-live=\{isLiveSupervised \? "on" : "off"\}/);

  const svcSrc = readFileSync(
    resolve(import.meta.dirname, "../../services/src/zaicode/zaicodeAuditAutopilotService.ts"),
    "utf8",
  );
  assert.match(svcSrc, /cancelQueuedOneshotsForWorkspace/);
  assert.match(svcSrc, /setProjectLifecycle/);
});
