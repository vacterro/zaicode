import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EventReducer,
  InMemorySessionEventStore,
  RewindScope,
  RewindStrategy,
  SessionEventType,
  createEventId,
  createMessageId,
  createPartId,
  createProjectId,
  createRootTraceContext,
  createSessionEvent,
  createSessionId,
  createTurnId,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import { SqliteSessionStore } from "@zcode/adapters";
import { AgentRuntime } from "@zcode/core";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { afterStateMutationSettingsOnly } from "../src/zcode-protocol/server-operations.js";
import { runBootGate } from "../../../../../scripts/zaicode-boot-gate.mjs";

test("T-599: rewindConversationToStart clears pre-prompt visible timeline_event rows and avoids dead-branch full reads", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-t599-clear-"));
  const store = new SqliteSessionStore({ dbPath: join(dir, "db.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessionId = createSessionId("sess_t599_clear");
  await store.createSession({
    id: sessionId,
    projectID: createProjectId("proj_t599"),
    slug: "t599-clear",
    directory: dir,
    title: "T-599 clear timeline test",
    version: "1.0.0",
  });

  const preTimelineId = createMessageId("msg_001_timeline");
  const userMsgId = createMessageId("msg_002_user");
  const asstMsgId = createMessageId("msg_003_asst");
  await store.saveMessage({
    id: preTimelineId,
    sessionID: sessionId,
    role: "assistant",
    parentID: preTimelineId,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    semantics: { origin: "system", kind: "timeline_event", uiVisibility: "visible" },
    time: { created: 1_000, completed: 1_001 },
  } as never);
  await store.savePart({
    id: createPartId("prt_001"),
    sessionID: sessionId,
    messageID: preTimelineId,
    type: "timeline",
    timelineType: "compact",
    label: "model switched",
  } as never);
  await store.saveMessage({
    id: userMsgId,
    sessionID: sessionId,
    role: "user",
    time: { created: 2_000 },
  } as never);
  await store.savePart({
    id: createPartId("prt_002"),
    sessionID: sessionId,
    messageID: userMsgId,
    type: "text",
    text: "hello",
  });
  await store.saveMessage({
    id: asstMsgId,
    sessionID: sessionId,
    role: "assistant",
    parentID: userMsgId,
    cost: 0,
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 2_010, completed: 2_020 },
  } as never);
  await store.savePart({
    id: createPartId("prt_003"),
    sessionID: sessionId,
    messageID: asstMsgId,
    type: "text",
    text: "world",
  });

  let fullMessagesCalls = 0;
  const origMessages = store.messages.bind(store);
  store.messages = async (input) => {
    if (!input.limit) fullMessagesCalls += 1;
    return origMessages(input);
  };

  const eventStore = new InMemorySessionEventStore();
  const runtime = new AgentRuntime(
    sessionId,
    {} as never,
    {
      eventStore,
      sessionStore: store,
      workingDirectory: dir,
      workspaceRoot: dir,
    } as never,
  );

  const events: SessionEvent[] = [];
  const result = await runtime.rewindConversationToStart({
    events,
    traceContext: createRootTraceContext(sessionId),
  });

  assert.ok(result);
  assert.equal(result.strategy, RewindStrategy.ActiveChain);
  assert.equal(result.keptMessageCount, 0);
  assert.equal(fullMessagesCalls, 1, "first clear reads full history at most once");

  const updatedSession = await store.getSession(sessionId);
  assert.deepEqual(updatedSession?.revert?.keptMessageIDs, []);
  assert.equal(updatedSession?.revert?.branchCutAfterMessageID, asstMsgId);

  const rewindEvent = events.find((e) => e.type === SessionEventType.RewindTriggered);
  assert.ok(rewindEvent);
  assert.equal((rewindEvent.payload as { reason?: string }).reason, "conversation_cleared");

  // Second clear on already-empty active branch uses activeBranchMessages + limit:1 -> 0 full reads and returns null.
  const second = await runtime.rewindConversationToStart({
    events: [],
    traceContext: createRootTraceContext(sessionId),
  });
  assert.equal(second, null);
  assert.equal(fullMessagesCalls, 1, "subsequent clear never full-scans dead branch");
});

test("T-599: ProductProjection wipes all rows (including pre-prompt timeline rows) on conversation_cleared", () => {
  const sessionId = createSessionId("sess_t599_proj");
  const projection = new ProductProjection(sessionId, "epoch-1");
  const turnId = createTurnId("turn_1");
  const ts = new Date("2026-11-22T12:00:00.000Z");

  // Emit a system/turn header + user + text so rows.totalCount > 0.
  projection.applyEvent({
    id: createEventId("ev_1"),
    sessionId,
    turnId,
    sequenceNumber: 1,
    timestamp: ts,
    traceId: "trace_1" as never,
    type: SessionEventType.TurnStarted,
    payload: { input: "hello", inputSize: 5 },
  });
  projection.applyEvent({
    id: createEventId("ev_2"),
    sessionId,
    turnId,
    sequenceNumber: 2,
    timestamp: ts,
    traceId: "trace_1" as never,
    type: SessionEventType.ModelComplete,
    payload: {
      content: "hi",
      messageId: createMessageId("msg_asst_1"),
      usage: { inputTokens: 120, outputTokens: 10, totalTokens: 130 },
    },
  });

  assert.ok(projection.getSnapshot().rows.totalCount > 0, "precondition: rows exist before clear");

  // Emit conversation_cleared with a targetMessageId that has NO row mapping (simulating pre-prompt timeline or unmapped msg).
  const deltas = projection.applyEvent({
    id: createEventId("ev_3"),
    sessionId,
    sequenceNumber: 3,
    timestamp: new Date("2026-11-22T12:00:01.000Z"),
    traceId: "trace_1" as never,
    type: SessionEventType.RewindTriggered,
    payload: {
      rewindId: "rewind_clear_1",
      scope: RewindScope.Conversation,
      strategy: RewindStrategy.ActiveChain,
      targetMessageId: createMessageId("msg_unmapped_timeline"),
      branchCutAfterMessageId: createMessageId("msg_asst_1"),
      branchGeneration: 1,
      reason: "conversation_cleared",
    },
  });

  assert.ok(deltas.some((d) => d.op === "row.removed" && d.fromRowId === 0));
  const after = projection.getSnapshot();
  assert.equal(after.rows.totalCount, 0, "clear must drive totalCount to 0 immediately");
  assert.equal(after.rows.window.length, 0);
});

test("T-599: afterStateMutationSettingsOnly emits state.updated without reading SQLite messages", async () => {
  let messageReads = 0;
  const notifications: unknown[] = [];
  const context = {
    deps: {
      sessionStore: {
        messages: async () => {
          messageReads += 1;
          return [];
        },
      },
    },
    notify: (msg: unknown) => notifications.push(msg),
  };
  const record = {
    activeAbortController: new AbortController(),
    stateRevision: 4,
    updatedAt: 0,
    workspace: { workspaceKey: "wk", workspacePath: "/repo" },
    app: {
      sessionId: "sess_settings_only",
      getMode: () => "yolo",
      getModel: () => "p/m",
      getThoughtLevel: () => "medium",
      getDefaultThoughtLevel: () => "medium",
      listThoughtLevels: () => ["low", "medium", "high"],
      listModels: () => [],
      getCurrentModelOption: () => ({
        contextWindow: 200_000,
        label: "p/m",
        ref: { providerId: "p", modelId: "m" },
      }),
      runtime: {
        getProjection: async () => ({ contextWindow: 200_000 }),
        getSessionModelSelection: () => ({ providerId: "p", modelId: "m" }),
      },
    },
  };

  await afterStateMutationSettingsOnly(context as never, record as never, "session_rewound");
  assert.equal(messageReads, 0, "must not read persisted messages");
  assert.equal(record.stateRevision, 5);
  assert.equal(notifications.length, 1);
  const note = notifications[0] as { method: string; params: { reason: string; revision: number; patch: { mode: { current: string } } } };
  assert.equal(note.method, "state.updated");
  assert.equal(note.params.reason, "session_rewound");
  assert.equal(note.params.revision, 5);
  assert.equal(note.params.patch.mode.current, "yolo");
});

test("T-599: EventReducer.reduce and InMemorySessionEventStore incremental cache stay fast and exact across 50k events and eviction", async () => {
  const sessionId = createSessionId("sess_t599_events");
  const store = new InMemorySessionEventStore();
  const reducer = new EventReducer();
  const turn1 = createTurnId("turn_1");
  const baseMs = Date.parse("2026-11-22T12:00:00.000Z");

  await store.append(
    createSessionEvent(SessionEventType.TurnStarted, sessionId, { input: "go", inputSize: 2 }, { turnId: turn1 }),
  );
  for (let i = 0; i < 40_000; i += 1) {
    await store.append({
      ...createSessionEvent(SessionEventType.ModelStreaming, sessionId, { kind: "text_delta", text: "x" }, { turnId: turn1 }),
      timestamp: new Date(baseMs + i),
    });
  }
  for (let i = 0; i < 500; i += 1) {
    await store.append({
      ...createSessionEvent(
        SessionEventType.StreamingToolLedgerUpdated,
        sessionId,
        { attemptId: "att-1", toolCallId: `tc-${i % 25}`, toolName: "Read", state: "streaming", index: i },
        { turnId: turn1 },
      ),
      timestamp: new Date(baseMs + 40_000 + i),
    });
  }

  const runtime = new AgentRuntime(
    sessionId,
    {} as never,
    { eventStore: store, workingDirectory: tmpdir(), workspaceRoot: tmpdir() } as never,
  );

  const startedAt = Date.now();
  const firstProj = await runtime.getProjection();
  const secondProj = await runtime.getProjection();
  const elapsedMs = Date.now() - startedAt;

  const expected = reducer.reduce(await store.getEvents(sessionId));
  assert.deepEqual(firstProj, expected);
  assert.deepEqual(secondProj, expected);
  assert.equal(firstProj.streamingToolLedger.length, 25);
  assert.ok(elapsedMs < 2_000, `40.5k event reduce + cached read should be fast, took ${elapsedMs}ms`);

  // Trigger Turn 2 -> evicts Turn 1 transient events (including StreamingToolLedgerUpdated).
  await store.append(
    createSessionEvent(SessionEventType.TurnComplete, sessionId, { tokenCount: 100 }, { turnId: turn1 }),
  );
  const turn2 = createTurnId("turn_2");
  await store.append(
    createSessionEvent(SessionEventType.TurnStarted, sessionId, { input: "next", inputSize: 4 }, { turnId: turn2 }),
  );
  const afterEvict = await runtime.getProjection();
  const expectedAfterEvict = reducer.reduce(await store.getEvents(sessionId));
  assert.deepEqual(afterEvict, expectedAfterEvict, "cache must invalidate cleanly on transient eviction");
  assert.equal(afterEvict.streamingToolLedger.length, 0);
});

test("T-599: runBootGate records smoke failure detail in boot-failed.json", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-t599-bootgate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoRoot = join(root, "zcode");
  const builtDir = join(repoRoot, "packages/desktop/dist-next/win-unpacked");
  mkdirSync(builtDir, { recursive: true });
  writeFileSync(join(builtDir, "ZAICODE.exe"), "stub");

  const errors: string[] = [];
  const res = runBootGate({
    repoRoot,
    distName: "dist-next",
    isWin: true,
    env: {},
    smoke: () => ({ status: null, signal: "SIGTERM", error: new Error("smoke timed out") }),
    log: { log() {}, warn() {}, error: (msg: string) => errors.push(msg) },
  });

  assert.equal(res.ok, false);
  assert.equal(res.action, "rejected");
  const marker = JSON.parse(readFileSync(join(repoRoot, "packages/desktop/dist-next/boot-failed.json"), "utf8"));
  assert.match(marker.detail, /signal=SIGTERM/);
  assert.match(marker.detail, /error=smoke timed out/);
  assert.ok(errors.some((line) => line.includes("signal=SIGTERM")));
});
