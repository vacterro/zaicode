import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { zaicodeAuditAutopilotNewCampaign, type ZaicodeAuditAutopilotCampaign } from "@zcode/shared";
import { zaicodeDirectorWatchingFor } from "../src/zaicode/zaicodeDirectorWatching.js";

const NOW = "2026-11-22T00:00:00.000Z";
const PATH = "/repo";
const source = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8");

function campaign(patch: {
  state?: ZaicodeAuditAutopilotCampaign["state"];
  campaignId?: string | null;
  projectState?: ZaicodeAuditAutopilotCampaign["projects"][number]["state"];
} = {}): ZaicodeAuditAutopilotCampaign {
  const record = zaicodeAuditAutopilotNewCampaign({
    autopilotId: `ap-${Math.random()}`,
    operatorActionId: "op",
    mode: "UNTIL_CLEAN",
    directorConfig: {
      enabled: true,
      modelId: "provider/model",
      mode: "UNTIL_CLEAN",
      policy: { kind: "default", version: "1.0.0" },
      modelPolicy: {
        projectModelIds: {},
        reasoningEffort: null,
        fallback: { mode: "fail_closed", modelId: null },
      },
      projects: [{ workspaceKey: "wk", workspacePath: PATH, projectName: "Repo", watching: true, acceptanceCriteria: "" }],
      budgets: { auditDepth: "deep", maxConcurrency: 4, maxIterations: null, costCeiling: null },
      triggers: {
        onGoalVerifiedComplete: true,
        onTicketCompleted: true,
        onExecutorHandback: true,
        manualReaudit: true,
      },
    },
    projects: [{ workspaceKey: "wk", workspacePath: PATH, projectName: "Repo" }],
    now: NOW,
  });
  if (patch.state) record.state = patch.state;
  if (patch.campaignId !== undefined) record.projects[0]!.campaignId = patch.campaignId;
  if (patch.projectState) record.projects[0]!.state = patch.projectState;
  return record;
}

test("an open Director audit reads AUDITING, not a bare RUNNING", () => {
  const result = zaicodeDirectorWatchingFor([campaign({ campaignId: "camp-1" })], PATH);
  assert.equal(result?.kind, "AUDITING");
  assert.equal(result?.openAudits, 1);
  assert.match(result?.label ?? "", /DIRECTOR 1 AUDIT/);
});

test("a published audit waiting for an executor reads WAITING_EXECUTOR", () => {
  const result = zaicodeDirectorWatchingFor([
    campaign({ state: "WAITING_EXECUTOR", projectState: "WAITING_EXECUTOR" }),
  ], PATH);
  assert.equal(result?.kind, "WAITING_EXECUTOR");
  assert.equal(result?.openAudits, 0);
});

test("a live campaign with no open audit still reads WATCHING", () => {
  const result = zaicodeDirectorWatchingFor([campaign()], PATH);
  assert.equal(result?.kind, "WATCHING");
});

test("a stopped campaign shows no watching badge", () => {
  assert.equal(zaicodeDirectorWatchingFor([campaign({ state: "STOPPED" })], PATH), null);
});

test("four open audits are counted on one project row", () => {
  const four = [1, 2, 3, 4].map((n) => campaign({ campaignId: `camp-${n}` }));
  const result = zaicodeDirectorWatchingFor(four, PATH);
  assert.equal(result?.openAudits, 4);
  assert.match(result?.label ?? "", /4 AUDITS/);
});

test("a different workspace is not contaminated", () => {
  assert.equal(zaicodeDirectorWatchingFor([campaign({ campaignId: "camp-1" })], "/other"), null);
});

test("T-631: an active Director campaign with a BLOCKED project names Resume and Stop as the way out", () => {
  const result = zaicodeDirectorWatchingFor(
    [campaign({ state: "RUNNING", projectState: "BLOCKED" })],
    PATH,
  );
  assert.equal(result?.kind, "BLOCKED");
  assert.equal(result?.label, "DIRECTOR BLOCKED");
  assert.match(result?.detail ?? "", /Resume/);
  assert.match(result?.detail ?? "", /Stop/);
});

test("a parked whole-campaign BLOCKED state (Director OFF) shows no stale DIRECTOR BLOCKED chip", () => {
  assert.equal(
    zaicodeDirectorWatchingFor([campaign({ state: "BLOCKED", projectState: "BLOCKED" })], PATH),
    null,
    "when Director is OFF (campaign not holding workspace), sidebar must not display DIRECTOR BLOCKED",
  );
  assert.equal(
    zaicodeDirectorWatchingFor([campaign({ state: "NO_PROGRESS", projectState: "NO_PROGRESS" })], PATH),
    null,
  );
});

test("T-631: the chip stays a clickable button outside the hover-hidden status zone", () => {
  const row = source("WorkspaceSidebarItem.tsx");
  const persistent = row.indexOf("data-zaicode-director-persistent");
  // The status span is the only zone that carries zoneStatusClass; anchor on its
  // literal class list, because the class variable itself is defined much higher.
  const statusSpan = row.indexOf('"flex min-w-0 max-w-[84px] overflow-hidden"');
  assert.ok(persistent > 0, "the row renders a persistent Director chip");
  assert.ok(statusSpan > 0, "the hover-hidden status span still exists");
  assert.ok(
    persistent < statusSpan && row.slice(persistent, statusSpan).includes("watching={zaicodeDirectorWatching}"),
    "the chip renders before and outside the status zone that hides on hover",
  );
  const chip = source("zaicode/ZaicodeAuditProgressChip.tsx");
  assert.match(chip, /data-zaicode-director-watching=\{watching\.kind\}/);
  assert.match(chip, /openAIDirectorForWorkspace/);
});
