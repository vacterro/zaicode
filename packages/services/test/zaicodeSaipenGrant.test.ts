import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSaipenPersistentGrant } from "../src/zaicode/zaicodeSaipenGrant.js";

/**
 * The persistent-grant reader: the boundary between "ZAICODE believes it may
 * repair" and "SAIPEN verified standing authority".
 *
 * Every case here is a way the answer must be NO. The reader is the only thing
 * standing between an audit finding and an unauthorized edit, so a lenient
 * branch is worse than a missing one.
 */

const STATE = (patch: Record<string, string> = {}): string => {
  const base: Record<string, string> = {
    saipen_home: '"/saipen"',
    goal_ingress: "goal-0f1e92d1031c9389",
    execution_intent: "goal",
    continuation_authority: "operator_persistent",
    authority_source: "E-6774",
    authority_until: "continuous_maintenance",
    safety_valve_mode: "checkpoint",
    last_event: "6823",
  };
  return `${Object.entries({ ...base, ...patch })
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n`;
};

/** A launcher stub that answers with `status` plus a matching log tail. */
function launcher(status: Record<string, unknown>, lastEvent = 6823) {
  return async (): Promise<string> => JSON.stringify({ ok: true, log_tail_event: lastEvent, ...status });
}

function workspace(t: { after: (fn: () => void) => void }, state = STATE()): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-grant-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".saipen"), { recursive: true });
  writeFileSync(join(root, ".saipen", "STATE.md"), state, "utf8");
  return root;
}

const PERSISTENT = {
  goal_authority: { state: "persistent_verified", detail: "Persistent operator authority verified", checkpoint_due: true },
  authority_source: "E-6774",
  authority_until: "continuous_maintenance",
};

test("1. a verified persistent grant is read, checkpoint due or not", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher(PERSISTENT),
  });
  assert.equal(answer.granted, true);
  assert.equal(answer.grant?.authoritySource, "E-6774");
  assert.equal(answer.grant?.scope, "continuous_maintenance");
  assert.equal(answer.grant?.goalIngress, "goal-0f1e92d1031c9389");
  // A due checkpoint is precisely what persistence survives: refusing here
  // would turn every 20-ticket boundary into an interruption.
  assert.equal(answer.grant?.checkpointDue, true);
});

test("2. a bounded grant covers nothing, however healthy the rest looks", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({
      ...PERSISTENT,
      goal_authority: { state: "bounded", detail: "No persistent grant" },
    }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /bounded/);
});

test("3. protocol-home authority is not standing authority", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({
      ...PERSISTENT,
      goal_authority: { state: "protocol_home", detail: "clears itself on cc" },
    }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /protocol_home/);
});

test("4. an invalid or revoked grant covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({
      ...PERSISTENT,
      goal_authority: { state: "invalid", detail: "Persistent authority invalid or revoked" },
    }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /invalid/);
});

test("5. a scope outside SAIPEN's own vocabulary covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({ ...PERSISTENT, authority_until: "until-friday" }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /grant scope/);
});

test("6. a forged authority source covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({ ...PERSISTENT, authority_source: "trust me" }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /authority source/);
});

test("7. STATE.md without a valid goal ingress covers nothing", async (t) => {
  const root = workspace(t, STATE({ goal_ingress: "goal-not-hex" }));
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher(PERSISTENT),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /goal_ingress/);
});

test("8. a stale status answer covers nothing", async (t) => {
  const root = workspace(t);
  // The launcher describes event 6822 while STATE.md is at 6823: the answer is
  // about a STATE that no longer exists.
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher(PERSISTENT, 6822),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /stale/);
});

test("9. an unfinished recovery covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({ ...PERSISTENT, recovery_pending: true }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /recovery/);
});

test("10. board errors cover nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({ ...PERSISTENT, board_errors: ["duplicate ticket"] }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /board error/);
});

test("11. a failed query covers nothing, and says why", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: async () => {
      throw new Error("launcher crashed");
    },
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /launcher crashed/);
});

test("12. a workspace with no SAIPEN memory covers nothing", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-grant-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher(PERSISTENT),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /not governed by SAIPEN/);
});

test("13. an unparsable answer covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: async () => "not json at all",
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /no JSON object/);
});

test("14. a status answer that is not ok covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: async () => JSON.stringify({ ok: false, code: "BOARD_LOCKED" }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /ok: false/);
});

test("15. a recovery conflict covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: launcher({ ...PERSISTENT, recovery_conflict: true }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /recovery/);
});

test("16. STATE.md rewritten during the query covers nothing", async (t) => {
  const root = workspace(t);
  const statePath = join(root, ".saipen", "STATE.md");
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    // Mutate the file while the launcher "thinks", then answer consistently
    // with the OLD content: the post-query check is the only thing that can
    // notice the answer no longer describes what is on disk.
    runLauncher: async () => {
      writeFileSync(statePath, `${STATE()}\n# appended\n`, "utf8");
      return JSON.stringify({ ok: true, log_tail_event: 6823, ...PERSISTENT });
    },
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /modified concurrently/);
});

test("17. a status answer with no goal_authority block covers nothing", async (t) => {
  const root = workspace(t);
  const answer = await readSaipenPersistentGrant(root, {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runLauncher: async () => JSON.stringify({ ok: true, log_tail_event: 6823 }),
  });
  assert.equal(answer.granted, false);
  assert.match(answer.detail, /no goal_authority block/);
});
