import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotAdmitIteration,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotProject,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";

const NOW = "2026-10-24T00:00:00.000Z";

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "zaicode-autopilot-store-"));
  return {
    root,
    store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function campaign() {
  return zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    now: NOW,
  });
}

test("a saved campaign reads back with its iteration history intact", async () => {
  const { store, cleanup } = await workspace();
  try {
    assert.equal(store.load("ap-1"), null);
    const state = campaign();
    zaicodeAuditAutopilotAdmitIteration(state, {
      workspaceKey: "wk",
      campaignId: "c1",
      runId: "r1",
      sourceIdentity: "src-1",
      at: NOW,
    });
    store.save(state);

    const reloaded = store.load("ap-1");
    assert.ok(reloaded);
    assert.equal(reloaded.autopilotId, "ap-1");
    // The iteration counter is the thing a crash must not reset: resetting it
    // would re-dispatch iteration 1 under a new campaign and re-run an audit
    // that already happened.
    assert.equal(zaicodeAuditAutopilotProject(reloaded, "wk")!.iteration, 1);
    assert.equal(zaicodeAuditAutopilotProject(reloaded, "wk")!.campaignId, "c1");
  } finally {
    await cleanup();
  }
});

test("a truncated record reads as absent rather than as a fresh campaign", async () => {
  const { root, store, cleanup } = await workspace();
  try {
    const state = campaign();
    zaicodeAuditAutopilotAdmitIteration(state, {
      workspaceKey: "wk",
      campaignId: "c1",
      runId: "r1",
      sourceIdentity: "src-1",
      at: NOW,
    });
    store.save(state);

    // Simulate a torn write: the file exists but is not a campaign.
    await writeFile(join(root, "ap-1", "campaign.json"), '{"schemaVersion":1,"autopilotId":"ap-1"', "utf8");
    assert.equal(store.load("ap-1"), null, "a half-written parent must never be trusted");
  } finally {
    await cleanup();
  }
});

test("a campaign of another schema version is not adopted silently", async () => {
  const { root, store, cleanup } = await workspace();
  try {
    const state = campaign();
    await mkdir(join(root, "ap-1"), { recursive: true });
    await writeFile(
      join(root, "ap-1", "campaign.json"),
      JSON.stringify({ ...state, schemaVersion: 99 }),
      "utf8",
    );
    assert.equal(store.load("ap-1"), null);
  } finally {
    await cleanup();
  }
});

test("a record under the wrong directory is not adopted as that campaign", async () => {
  const { root, store, cleanup } = await workspace();
  try {
    const state = campaign();
    await mkdir(join(root, "ap-2"), { recursive: true });
    await writeFile(join(root, "ap-2", "campaign.json"), JSON.stringify(state), "utf8");
    // The file's own identity says ap-1; asking for ap-2 must not hand back a
    // campaign whose id disagrees with the path.
    assert.equal(store.load("ap-2"), null);
  } finally {
    await cleanup();
  }
});

test("list skips unreadable records and returns the newest first", async () => {
  const { store, cleanup } = await workspace();
  try {
    const older = campaign();
    store.save(older);
    const newer = { ...campaign(), autopilotId: "ap-2", createdAt: "2026-10-25T00:00:00.000Z" };
    store.save(newer);
    await mkdir(join(store.root(), "broken"), { recursive: true });
    await writeFile(join(store.root(), "broken", "campaign.json"), "not json", "utf8");

    const all = store.list();
    assert.deepEqual(all.map((entry) => entry.autopilotId), ["ap-2", "ap-1"]);
  } finally {
    await cleanup();
  }
});

test("concurrent writers for one campaign are serialised, so a read-modify-write cannot interleave", async () => {
  const { store, cleanup } = await workspace();
  try {
    const state = campaign();
    store.save(state);
    const order: string[] = [];
    const work = (label: string) =>
      store.withCampaign("ap-1", async () => {
        order.push(`${label}:start`);
        await new Promise((done) => setTimeout(done, 5));
        order.push(`${label}:end`);
      });
    await Promise.all([work("a"), work("b"), work("c")]);
    assert.deepEqual(order, [
      "a:start",
      "a:end",
      "b:start",
      "b:end",
      "c:start",
      "c:end",
    ]);
  } finally {
    await cleanup();
  }
});

test("a writer that arrives while the queue is draining still waits its turn", async () => {
  const { store, cleanup } = await workspace();
  try {
    let releaseSecond!: () => void;
    const secondMayFinish = new Promise<void>((done) => {
      releaseSecond = done;
    });
    const order: string[] = [];

    const first = store.withCampaign("ap-1", () => {
      order.push("first");
    });
    const second = store.withCampaign("ap-1", async () => {
      order.push("second:start");
      await secondMayFinish;
      order.push("second:end");
    });

    // Let the first writer finish AND its cleanup settle, so a cleanup that
    // deletes the queue head unconditionally has already done so. Registering
    // the third writer only now is what makes the guard observable: it must
    // still see the second writer's tail and wait behind it.
    await first;
    await new Promise((done) => setTimeout(done, 20));
    let thirdStarted = false;
    const third = store.withCampaign("ap-1", () => {
      thirdStarted = true;
      order.push("third");
    });
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(thirdStarted, false, "the third writer ran alongside the second");

    releaseSecond();
    await Promise.all([second, third]);
    assert.deepEqual(order, ["first", "second:start", "second:end", "third"]);
  } finally {
    await cleanup();
  }
});

test("a failing writer does not wedge the queue for the next one", async () => {
  const { store, cleanup } = await workspace();
  try {
    await assert.rejects(
      store.withCampaign("ap-1", async () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    const answer = await store.withCampaign("ap-1", async () => "next ran");
    assert.equal(answer, "next ran");
  } finally {
    await cleanup();
  }
});

test("an event raised inside a locked step reaches the lock through runDetached, after the step", async () => {
  const { store, cleanup } = await workspace();
  try {
    // An event listener runs in the async context that raised the event. A
    // session turn started by a Director step raises its terminal event there,
    // with the step's held-set (the packaged fleet lost every executor reply).
    const listeners: Array<() => void> = [];
    const order: string[] = [];
    let inherited!: Promise<string>;
    let detached!: Promise<unknown>;
    listeners.push(() => {
      inherited = store.withCampaign("ap-1", () => {
        order.push("inherited");
      }).then(() => "admitted", (error: Error) => error.message);
    });
    listeners.push(() => {
      detached = store.runDetached(() =>
        store.withCampaign("ap-1", () => {
          order.push("detached");
        }),
      );
    });
    await store.withCampaign("ap-1", async () => {
      order.push("step:start");
      await new Promise((done) => setTimeout(done, 5));
      for (const listener of listeners) listener();
      order.push("step:end");
    });
    assert.match(await inherited, /not reentrant/);
    await detached;
    assert.deepEqual(order, ["step:start", "step:end", "detached"]);
  } finally {
    await cleanup();
  }
});
