import assert from "node:assert/strict";
import test from "node:test";
import { resolveWorkspaceKey } from "@zcode/shared";
import {
  HostOutboxReadModel,
  ZAICODE_SAIPEN_COLLECT_PRODUCERS,
  ZAICODE_SUB_COLLECT_ROLES,
  zaicodeCanDispatchCollect,
  zaicodeCollectCommand,
  zaicodeCollectOutcomeFor,
  zaicodeIsCollectTerminalOutcome,
} from "../src/zaicode/zaicodeHostOutbox.js";
type DirEntry = { name: string; type: string };
type Slice = { content: string; totalBytes: number };

function files(options: {
  dirs?: Record<string, DirEntry[]>;
  texts?: Record<string, Slice>;
  errors?: Record<string, Error>;
} = {}) {
  const reads: string[] = [];
  const texts = { ...options.texts };
  return {
    reads,
    texts,
    readdir: async ({ path }: { path: string }) => {
      const found = options.dirs?.[path];
      if (!found) throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
      return found;
    },
    readTextFile: async ({ path }: { path: string }) => {
      reads.push(path);
      if (options.errors?.[path]) throw options.errors[path]!;
      const found = texts[path];
      if (!found) throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
      return found;
    },
  };
}

const ROOT = "/workspace/.saipen/extensions/subs";
const TIMER = { set: () => 1, clear: () => undefined };

test("T565 A/B/O: HOST read finds READY with no pane, hidden window, and later generations", async () => {
  globalThis.document = { visibilityState: "hidden" } as Document;
  const outboxPath = `${ROOT}/saihunt/kitchen/OUTBOX.md`;
  const fileService = files({
    dirs: { [ROOT]: [{ name: "saihunt", type: "directory" }] },
    texts: {
      [outboxPath]: {
        content:
          "## HUNT-001: ready package\n- **status:** ready\n- **producer:** saihunt\n- **source_head:** head-a\n- **source_tree_fingerprint:** tree-a\n- **role_revision:** role-a",
        totalBytes: 200,
      },
    },
  });
  const model = new HostOutboxReadModel("/workspace", fileService as never, TIMER as never);
  const first = await model.readOnce();
  assert.equal(first.counts.ready, 1);
  assert.equal(first.producers[0], "saihunt");
  assert.ok(fileService.reads.length > 0, "hidden window must not skip the read");

  // A later, legitimately new generation is discovered on the next sweep.
  fileService.reads.length = 0;
  fileService.texts[outboxPath] = {
    content:
      "## HUNT-002: fresh package\n- **status:** ready\n- **producer:** saihunt\n- **source_head:** head-b\n- **source_tree_fingerprint:** tree-b\n- **role_revision:** role-b",
    totalBytes: 200,
  };
  const second = await model.readOnce();
  assert.deepEqual(fileService.reads, [outboxPath], "new generation is re-read once");
  assert.equal(second.packages[0]?.id, "HUNT-002");
  assert.equal(second.counts.ready, 1);
  delete (globalThis as { document?: Document }).document;
});

test("T565 L: missing, permission and corrupt OUTBOX reads keep distinct causes", async () => {
  const fileService = files({
    dirs: { [ROOT]: [
      { name: "saihunt", type: "directory" },
      { name: "saitest", type: "directory" },
      { name: "saiwiki", type: "directory" },
    ] },
    texts: {
      [`${ROOT}/saihunt/kitchen/OUTBOX.md`]: { content: "", totalBytes: 0 },
      [`${ROOT}/saiwiki/kitchen/OUTBOX.md`]: { content: "## WIKI-001: broken\nnot a field", totalBytes: 40 },
    },
    errors: { [`${ROOT}/saitest/kitchen/OUTBOX.md`]: new Error("EACCES: permission denied") },
  });
  const model = new HostOutboxReadModel("/workspace", fileService as never, TIMER as never);
  const snapshot = await model.readOnce();
  assert.equal(snapshot.counts.ready, 0);
  assert.deepEqual(
    snapshot.fileErrors?.map((entry) => [entry.role, entry.kind, entry.message]),
    [
      ["saihunt", "missing", "missing"],
      ["saitest", "permission", "EACCES: permission denied"],
    ],
  );
});

test("T565 D: Auto OFF policy refuses automatic collect but allows explicit manual collect", async () => {
  const key = resolveWorkspaceKey({ workspacePath: "/workspace" });
  assert.equal(
    zaicodeCanDispatchCollect({ workspaceKey: key, smartMode: false, autoProjects: {}, manual: false }),
    false,
  );
  assert.equal(
    zaicodeCanDispatchCollect({ workspaceKey: key, smartMode: false, autoProjects: {}, manual: true }),
    true,
  );
  assert.equal(
    zaicodeCanDispatchCollect({
      workspaceKey: key,
      smartMode: false,
      autoCollect: true,
      autoProjects: { [key]: { smartMode: true } },
      manual: false,
    }),
    true,
    "a project override enables AUTO for that project only",
  );
});

test("T628: Auto Collect is its own switch; manual COLLECT never asks it", () => {
  const key = resolveWorkspaceKey({ workspacePath: "/workspace" });
  const gate = (input: {
    smartMode: boolean;
    autoCollect?: boolean;
    autoProjects?: Record<string, Partial<{ smartMode: boolean; autoCollect: boolean }>>;
    manual: boolean;
  }) => zaicodeCanDispatchCollect({ workspaceKey: key, autoProjects: {}, ...input });
  // AUTO ON + Auto Collect OFF: ordinary autonomous work continues, no collect.
  assert.equal(gate({ smartMode: true, autoCollect: false, manual: false }), false);
  // AUTO ON + Auto Collect ON: only now may a ready package dispatch itself.
  assert.equal(gate({ smartMode: true, autoCollect: true, manual: false }), true);
  // AUTO OFF: no automatic collect even with the Collect switch on.
  assert.equal(gate({ smartMode: false, autoCollect: true, manual: false }), false);
  // An older settings file without the field means OFF.
  assert.equal(gate({ smartMode: true, manual: false }), false);
  // The explicit COLLECT action is the operator's own dispatch.
  assert.equal(gate({ smartMode: false, autoCollect: false, manual: true }), true);
  assert.equal(gate({ smartMode: true, autoCollect: false, manual: true }), true);
  // A project override replaces only its own field, in both directions.
  assert.equal(
    gate({ smartMode: false, autoCollect: true, autoProjects: { [key]: { smartMode: true } }, manual: false }),
    true,
  );
  assert.equal(
    gate({ smartMode: true, autoCollect: false, autoProjects: { [key]: { autoCollect: true } }, manual: false }),
    true,
  );
  assert.equal(
    gate({ smartMode: true, autoCollect: true, autoProjects: { [key]: { autoCollect: false } }, manual: false }),
    false,
  );
  assert.equal(
    gate({
      smartMode: false,
      autoCollect: true,
      autoProjects: { [key]: { smartMode: false, autoCollect: true } },
      manual: false,
    }),
    false,
    "AUTO stays the outer gate",
  );
});

test("T565 E/G: installed CLI grammar is resolved per role; Host ACK is never terminal success", () => {
  assert.equal(zaicodeCollectCommand("saiwiki"), "saipen collect saiwiki");
  assert.equal(zaicodeCollectCommand("saihunt"), "saipen sub collect saihunt");
  assert.equal(zaicodeCollectCommand("unknown"), null);
  assert.deepEqual([...ZAICODE_SAIPEN_COLLECT_PRODUCERS], ["saitranslate", "saiwiki"]);
  assert.deepEqual([...ZAICODE_SUB_COLLECT_ROLES], ["saihunt", "saitest", "saipython", "saiui"]);

  const acked = zaicodeCollectOutcomeFor("HOST_ACCEPTED", "command accepted");
  assert.equal(acked.status, "EXECUTING");
  assert.equal(acked.terminal, false);
  assert.equal(zaicodeIsCollectTerminalOutcome(acked), false);
  const refused = zaicodeCollectOutcomeFor("INVALID_ROLE", "INVALID_ROLE: saihunt");
  assert.equal(refused.status, "REFUSED");
  assert.equal(refused.terminal, true);
  const intake = zaicodeCollectOutcomeFor("INTAKE_ACCEPTED", "collect ticket opened");
  assert.equal(intake.status, "INTAKE_ACCEPTED");
  assert.equal(intake.terminal, false);
});
