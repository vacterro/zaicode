import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_AUDIT_SOURCE_WATCH_INTERVAL_MS,
  zaicodeAuditAutopilotNeedsWakeup,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotSourceWatchDecision,
  zaicodeAuditAutopilotSourceWatchDue,
} from "../src/zaicode-audit-autopilot.js";
import type { ZaicodeDirectorConfig } from "../src/zaicode-ai-director.js";

const NOW = "2026-12-01T09:00:00.000Z";
const OLD = "2026-12-01T08:00:00.000Z";

function campaignWithDormantProject(state: "QUIESCENT" | "CLEAN_VERIFIED" | "NO_PROGRESS") {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-watch",
    operatorActionId: "op-watch",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "ws-watch", workspacePath: "/repo/watch", projectName: "Watch" }],
    now: NOW,
  });
  campaign.state = state;
  campaign.directorConfig = { enabled: true } as unknown as ZaicodeDirectorConfig;
  const project = campaign.projects[0]!;
  project.state = state;
  project.lastSourceWatchAt = OLD;
  project.watchedSourceIdentity = "sha256:rev-1";
  return { campaign, project };
}

test("T-774/01: source watch is due only for dormant, enabled projects past the interval", () => {
  const base = {
    state: "QUIESCENT" as const,
    autopilotEnabled: true,
    lastSourceWatchAt: null,
  };
  assert.equal(zaicodeAuditAutopilotSourceWatchDue(base, NOW), true);
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDue(
      { ...base, lastSourceWatchAt: "2026-12-01T08:50:00.000Z" },
      NOW,
    ),
    false,
  );
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDue(
      { ...base, lastSourceWatchAt: "2026-12-01T08:44:00.000Z" },
      NOW,
    ),
    true,
  );
  assert.equal(zaicodeAuditAutopilotSourceWatchDue({ ...base, state: "RUNNING" }, NOW), false);
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDue({ ...base, autopilotEnabled: false }, NOW),
    false,
  );
});

test("T-774/02: the watch decision reopens on drift and records on first/unchanged bytes", () => {
  const base = {
    state: "QUIESCENT" as const,
    lastSourceWatchAt: OLD,
    watchedSourceIdentity: "sha256:rev-1",
    nowIso: NOW,
  };
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDecision({
      ...base,
      lastSourceWatchAt: "2026-12-01T08:55:00.000Z",
      currentSourceIdentity: "sha256:rev-2",
    }),
    "SKIP",
  );
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDecision({ ...base, currentSourceIdentity: "sha256:rev-1" }),
    "RECORD",
  );
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDecision({ ...base, currentSourceIdentity: "sha256:rev-2" }),
    "REOPEN",
  );
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDecision({
      ...base,
      watchedSourceIdentity: null,
      currentSourceIdentity: "sha256:rev-2",
    }),
    "RECORD",
  );
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDecision({
      ...base,
      currentSourceIdentity: "partial:scan-truncated",
    }),
    "RECORD",
  );
  assert.equal(
    zaicodeAuditAutopilotSourceWatchDecision({
      ...base,
      state: "RUNNING",
      currentSourceIdentity: "sha256:rev-2",
    }),
    "SKIP",
  );
});

test("T-774/03: heartbeat wakes a dormant Director project for its source watch", () => {
  const { campaign, project } = campaignWithDormantProject("CLEAN_VERIFIED");
  assert.equal(zaicodeAuditAutopilotNeedsWakeup(campaign, NOW), true);

  project.lastSourceWatchAt = NOW;
  assert.equal(zaicodeAuditAutopilotNeedsWakeup(campaign, NOW), false);

  project.lastSourceWatchAt = OLD;
  campaign.directorConfig = undefined;
  assert.equal(zaicodeAuditAutopilotNeedsWakeup(campaign, NOW), false);
});

test("T-774/04: the watch interval is bounded and exported for the host heartbeat", () => {
  assert.equal(ZAICODE_AUDIT_SOURCE_WATCH_INTERVAL_MS, 15 * 60_000);
});
