import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const source = (relative: string) =>
  readFileSync(join(import.meta.dirname, "../src", relative), "utf8");

function section(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = text.indexOf(end, from + start.length);
  return text.slice(from, to >= 0 ? to : undefined);
}

test("T-758 XXV §8: live lanes are readable cards, not a dense UUID table", () => {
  const panels = source("zaicode/director/ZaicodeDirectorConsolePanels.tsx");
  const lanes = section(panels, "export function DirectorLiveLanesSection", "export function DirectorProjectInspector");
  assert.doesNotMatch(lanes, /<table/, "no table squeezes long identifiers into columns");
  assert.doesNotMatch(lanes, /<th /, "no column header row");
  assert.match(lanes, /text-ui-lg/, "project/heading type uses the readable scale");
  assert.match(lanes, /text-ui-base/, "body type uses the readable scale");
  assert.match(lanes, /data-testid="director-lane-details"/, "raw identifiers live in expandable details");
  assert.match(lanes, /<CopyableId /, "details expose copyable diagnostics");
  assert.match(panels, /data-testid="director-lane-copy"/, "the copy control exists");
  assert.match(lanes, /zaicode\.director\.console\.currentAction/, "the current action is visible without opening details");
  assert.match(lanes, /zaicode\.director\.console\.reasonForAction/, "the reason is visible without opening details");
  assert.match(lanes, /zaicode\.director\.console\.nextAction/, "the next action is visible without opening details");
  assert.match(lanes, /zaicode\.director\.console\.stateHeldFor/, "current elapsed time is shown");
  assert.match(lanes, /zaicode\.director\.console\.lastProgress/);
  assert.match(lanes, /zaicode\.director\.console\.verification/);
  assert.match(lanes, /zaicode\.director\.console\.effectiveModel/);
  assert.match(lanes, /zaicode\.director\.console\.restoredSnapshot/, "live state is distinguished from a restored snapshot");
  assert.match(lanes, /director-live-occupancy/, "actual global occupancy is shown");
});

test("T-758 XXV §8: the inspector and chrome no longer squeeze IDs into the primary text", () => {
  const panels = source("zaicode/director/ZaicodeDirectorConsolePanels.tsx");
  const inspector = section(panels, "export function DirectorProjectInspector", "export function DirectorToolsPanel");
  assert.match(inspector, /text-ui-base/);
  assert.match(inspector, /data-testid="director-inspector-details"/);
  assert.match(inspector, /data-testid="director-inspector-details"[\s\S]*CopyableId/, "IDs are in details with copy");

  const history = source("zaicode/director/ZaicodeDirectorHistoryPanel.tsx");
  assert.doesNotMatch(history, /text-ui-md/, "undefined type token removed");
  assert.match(history, /text-ui-lg/, "primary heading uses the larger scale");
  assert.match(history, /data-testid="director-host-details"/, "host campaign IDs moved into details");
});

test("T-758 XXV §8: the dashboard keeps IDs out of the primary report", () => {
  const dashboard = source("zaicode/director/ZaicodeAIDirectorDashboard.tsx");
  assert.match(dashboard, /text-ui-lg/);
  assert.match(dashboard, /zaicode\.director\.dashboard\.technicalDetailsSource/);
  assert.doesNotMatch(dashboard, /Campaign \{latestCampaign\.autopilotId\}/, "campaign id is not a headline");
});

test("T-758 XXVI §3 / XXVII §3: live settings do not require exactly one active campaign", () => {
  const page = source("zaicode/director/ZaicodeAIDirectorPage.tsx");
  assert.doesNotMatch(page, /activeCampaigns\.length === 1 \? \(\s*<Button[^>]*ai-director-save-next-iteration/);
  assert.doesNotMatch(
    page,
    /disabled=\{!autopilots \|\| busy !== null \|\| activeCampaigns\.length === 0\}[\s\S]{0,200}ai-director-save-next-iteration/,
    "a zero-campaign state must still persist the global concurrency policy",
  );
  assert.match(page, /updateConcurrencyPolicy\(policy\)/, "the save applies one global policy");
  assert.match(page, /validateDirectorConcurrencyInput\(concurrencyMode, maxConcurrency\)/);
  assert.match(page, /if \(!modelId\) \{ setNotice\(strings\.savedNextIteration\)/, "no model is needed for the concurrency save");
});

test("T-758: the live console passes the snapshot/live distinction into the lanes", () => {
  const console = source("zaicode/director/ZaicodeDirectorLiveConsole.tsx");
  assert.match(console, /<DirectorLiveLanesSection[\s\S]*?disconnected=\{disconnected\}/);
});
