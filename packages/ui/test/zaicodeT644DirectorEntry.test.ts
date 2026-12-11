import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// SAIHANDOFF-5 §15/§18: the AI DIRECTOR entry must land on the ONE control
// surface when nothing is supervised, and inside the product it must never open
// a second Director window. These are wiring facts, so they are asserted on the
// owning modules (the panels need a live Host service to render).
//
// SAIHANDOFF-33 §15 supersedes the per-workspace tab decision: the opening tab
// describes the WHOLE supervised set, and navigation to LIVE happens on an
// explicit successful Start, never on a live refresh.

const source = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8");

test("T644: an idle Director workspace opens on SETTINGS, any supervised project on LIVE", () => {
  const workspace = source("zaicode/director/ZaicodeDirectorWorkspace.tsx");
  assert.match(workspace, /useZaicodeDirectorAnyWatching\(\)/);
  assert.match(workspace, /initialTab=\{watching \? "LIVE" : "SETTINGS"\}/);
  // The one navigation event: a successful Start, not a refresh.
  assert.match(workspace, /onStarted=/);
  assert.match(workspace, /tabRequest=/);
  const console_ = source("zaicode/director/ZaicodeDirectorLiveConsole.tsx");
  assert.match(console_, /const \[tab, setTab\] = useState<ConsoleTab>\(initialTab\)/);
  assert.match(console_, /appliedTabRequest/);
  assert.match(console_, /setTab\(tabRequest\.tab\)/);
});

test("T644: a successful Start reports the admitted campaign id to the console", () => {
  const page = source("zaicode/director/ZaicodeAIDirectorPage.tsx");
  assert.match(page, /onStarted\?: \(autopilotId: string\) => void/);
  assert.match(page, /if \(started\?\.autopilotId\) onStarted\?\.\(started\.autopilotId\)/);
});

test("T644: inside ZAICODE the Director page offers no second-window route", () => {
  const page = source("zaicode/director/ZaicodeAIDirectorPage.tsx");
  assert.match(page, /isZaicodeProductMode\(\) \? null : \(/);
  assert.match(page, /OpenDirectorLiveConsole/);
});
