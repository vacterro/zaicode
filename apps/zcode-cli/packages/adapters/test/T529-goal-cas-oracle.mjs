import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readSessionTarget,
  setSessionTarget,
  updateSessionTargetStatus,
} from "../src/storage/session-target.js";

function database() {
  const root = mkdtempSync(join(tmpdir(), "zcode-goal-cas-"));
  const db = new DatabaseSync(join(root, "db.sqlite"));
  db.exec(`
    create table session (id text primary key, time_updated integer not null);
    create table session_target (
      session_id text primary key,
      target_id text not null,
      objective text not null,
      summary_title text,
      status text not null,
      pause_origin text,
      token_budget integer,
      tokens_used integer not null,
      time_used_seconds integer not null,
      active_input_id text,
      active_run_started_at integer,
      active_run_last_seen_at integer,
      time_created integer not null,
      time_updated integer not null
    );
  `);
  db.prepare("insert into session (id, time_updated) values (?, ?)").run("sess_goal_cas", Date.now());
  return { db, root };
}

async function withDatabase(run) {
  const { db, root } = database();
  try {
    await run(db);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function seed(db, status) {
  const now = Date.now();
  const targetID = randomUUID();
  db.prepare(`
    insert into session_target (
      session_id, target_id, objective, summary_title, status, pause_origin,
      token_budget, tokens_used, time_used_seconds, active_input_id,
      active_run_started_at, active_run_last_seen_at, time_created, time_updated
    ) values (?, ?, ?, null, ?, null, null, 0, 0, null, null, null, ?, ?)
  `).run("sess_goal_cas", targetID, "first", status, now, now);
  return readSessionTarget(db, { sessionID: "sess_goal_cas" });
}

test("setSessionTarget refuses the same-generation active-to-complete race", async () => {
  await withDatabase(async (db) => {
    const observed = seed(db, "active");
    const terminal = updateSessionTargetStatus(db, {
      sessionID: "sess_goal_cas",
      status: "complete",
    });
    assert.equal(terminal.status, "complete");
    const before = readSessionTarget(db, { sessionID: "sess_goal_cas" });

    const refused = setSessionTarget(db, {
      objective: "second",
      sessionID: "sess_goal_cas",
      status: "active",
      expectedTargetID: observed.targetID,
      expectedTargetStatus: observed.status,
      expectedTargetUpdatedAt: observed.time.updated,
    });

    assert.deepEqual(refused, before);
    assert.deepEqual(readSessionTarget(db, { sessionID: "sess_goal_cas" }), before);
  });
});

test("updateSessionTargetStatus refuses the same-generation paused-to-complete race", async () => {
  await withDatabase(async (db) => {
    seed(db, "active");
    const paused = updateSessionTargetStatus(db, {
      sessionID: "sess_goal_cas",
      status: "paused",
    });
    const terminal = updateSessionTargetStatus(db, {
      sessionID: "sess_goal_cas",
      status: "complete",
    });
    assert.equal(terminal.status, "complete");
    const before = readSessionTarget(db, { sessionID: "sess_goal_cas" });

    const refused = updateSessionTargetStatus(db, {
      sessionID: "sess_goal_cas",
      status: "active",
      expectedTargetID: paused.targetID,
      expectedTargetStatus: paused.status,
      expectedTargetUpdatedAt: paused.time.updated,
    });

    assert.equal(refused, null);
    assert.deepEqual(readSessionTarget(db, { sessionID: "sess_goal_cas" }), before);
  });
});
