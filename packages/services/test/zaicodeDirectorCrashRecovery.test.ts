import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorLifecycleRecord,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";

const NOW = "2026-11-22T00:00:00.000Z";
const AID = "ap-crash";

function record(key: string): ZaicodeDirectorLifecycleRecord {
  return {
    id: `id-${key}`,
    at: NOW,
    kind: "JOB_TERMINAL",
    key,
    project: "Repo",
    workspaceKey: "wk",
    state: "RUNNING",
    evidence: [`job ${key} succeeded`],
  };
}

function campaign(): ZaicodeAuditAutopilotCampaign {
  const built = zaicodeAuditAutopilotNewCampaign({
    autopilotId: AID,
    operatorActionId: "op",
    mode: "BOUNDED",
    maxIterations: 3,
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    now: NOW,
  });
  built.state = "CLEAN_VERIFIED";
  const project = built.projects[0]!;
  project.state = "CLEAN_VERIFIED";
  project.consecutiveClean = 2;
  project.sourceIdentity = "git:head-1";
  return built;
}

function root(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "zcode-director-crash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function journalPath(dir: string): string {
  return join(dir, AID, "director-events.ndjson");
}

test("crash after the projection write is repaired into the journal on the next guarded read", async (t) => {
  const dir = root(t);
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => dir });
  const saved = campaign();
  saved.directorEvents = [record("K1")];
  saved.directorEventsTotal = 1;
  store.save(saved);
  assert.equal(existsSync(journalPath(dir)), false, "precondition: the journal append never happened");

  await store.withCampaign(AID, () => undefined);

  const lines = readFileSync(journalPath(dir), "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).key, "K1");
});

test("crash after the journal append replays the admission into the projection exactly once", async (t) => {
  const dir = root(t);
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => dir });
  store.save(campaign());
  mkdirSync(join(dir, AID), { recursive: true });
  appendFileSync(journalPath(dir), `${JSON.stringify(record("K2"))}\n`, "utf8");

  await store.withCampaign(AID, () => undefined);
  const after = store.load(AID)!;
  assert.equal(after.projects[0]!.state, "RUNNING", "the lost review was restored from the journal");
  assert.equal(after.projects[0]!.consecutiveClean, 0);
  assert.equal(after.directorEvents?.filter((entry) => entry.key === "K2").length, 1);

  await store.withCampaign(AID, () => undefined);
  const replay = store.load(AID)!;
  assert.equal(replay.directorEvents?.filter((entry) => entry.key === "K2").length, 1, "replay is idempotent");
  const lines = readFileSync(journalPath(dir), "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 1, "no duplicate journal line");
});

test("an explicit operator stop is never undone by journal replay", async (t) => {
  const dir = root(t);
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => dir });
  const stopped = campaign();
  stopped.state = "STOPPED";
  stopped.projects[0]!.state = "STOPPED";
  stopped.stop = { by: "operator", code: null, reason: "operator stopped the campaign", at: NOW };
  store.save(stopped);
  mkdirSync(join(dir, AID), { recursive: true });
  appendFileSync(journalPath(dir), `${JSON.stringify(record("K3"))}\n`, "utf8");

  await store.withCampaign(AID, () => undefined);
  const after = store.load(AID)!;
  assert.equal(after.projects[0]!.state, "STOPPED");
  assert.equal(after.state, "STOPPED");
});

test("a partially written trailing journal line is ignored and never becomes evidence", async (t) => {
  const dir = root(t);
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => dir });
  store.save(campaign());
  mkdirSync(join(dir, AID), { recursive: true });
  appendFileSync(journalPath(dir), '{"key":"K4","id":"id-K4","kind":"JOB_TERM', "utf8");

  await store.withCampaign(AID, () => undefined);
  const after = store.load(AID)!;
  assert.equal(after.projects[0]!.state, "CLEAN_VERIFIED");
  assert.equal(after.directorEvents?.length ?? 0, 0);
});
