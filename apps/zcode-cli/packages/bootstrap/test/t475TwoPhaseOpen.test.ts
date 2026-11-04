import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import { ConversationV4Gateway } from "../src/zcode-protocol-v4/v4-gateway.js";

const SESSION = "sess-t475";
const BOUNDED_TAIL = 60;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// Synthetic transcript: 200 persisted messages. The bounded tail is the last
// PROTOCOL_V4_LIMITS.snapshotTailWindowRows slice, exactly what the UI can show
// on first paint without the full projection.
function transcript(count: number): any[] {
  return Array.from({ length: count }, (_, index) => ({ info: { id: `msg-${index}` }, parts: [] }));
}

function fixture(tail: any[] | null, fullCount = 200) {
  const resume = deferred<{ status: "resumed"; persistedMessages: any[] }>();
  const hydrationInputs: Array<number | undefined> = [];
  let tailReads = 0;
  const gateway = new ConversationV4Gateway({
    // Cold session: not in the runtime registry, must be resumed from persistence.
    sessionExists: () => false,
    emitWireFrame: () => {},
    resumePersistedSession: async () => resume.promise,
    readPersistedSessionTail: async () => { tailReads += 1; return tail; },
    loadPersistedEvents: async (_sessionId: string, persistedMessages?: any[]) => {
      hydrationInputs.push(persistedMessages?.length);
      return { events: [], synthesized: true, sourceEventSeq: 0 };
    },
  } as any, { createLogEpoch: () => "epoch-t475" });
  return {
    gateway,
    resume,
    hydrationInputs,
    tailReads: () => tailReads,
    full: transcript(fullCount),
    tail: transcript(fullCount).slice(-BOUNDED_TAIL),
  };
}

const params = { topic: conversationTopic(SESSION), connectionId: "client-t475", clientMode: "desktop-continuous" };

test("T-475 bounded VIEW snapshot precedes full resume; command query stays behind AGENT_READY", async () => {
  const s = fixture(transcript(200).slice(-BOUNDED_TAIL));
  try {
    const opening = s.gateway.subscribe(params);
    const commandQuery = s.gateway.queryCommands({ commands: [{ sessionId: SESSION, commandId: "cmd-t475" }] });
    let querySettled = false;
    void commandQuery.then(() => { querySettled = true; });

    const initial = await opening;
    assert.equal(initial.initialFrame?.payload.kind, "snapshot", "first frame must be a snapshot");
    assert.equal(querySettled, false, "command queries must wait for full runtime resume");
    assert.deepEqual(s.hydrationInputs, [BOUNDED_TAIL], "VIEW hydrate reads only the bounded tail");

    s.resume.resolve({ status: "resumed", persistedMessages: s.full });
    await commandQuery;
    assert.deepEqual(
      s.hydrationInputs,
      [BOUNDED_TAIL, 200],
      "AGENT_READY hydrate force-rebuilds from the full transcript after the bounded VIEW",
    );
  } finally {
    s.gateway.dispose();
  }
});

test("T-475 rewind/fork refusal skips bounded view and waits for full resume", async () => {
  const s = fixture(null);
  try {
    let settledOpening = false;
    const opening = s.gateway.subscribe(params).then((result) => { settledOpening = true; return result; });
    await settled();
    assert.equal(s.tailReads(), 1, "the host is asked for a safe tail");
    assert.equal(settledOpening, false, "unsafe bounded history must not produce a view frame");

    s.resume.resolve({ status: "resumed", persistedMessages: s.full });
    const result = await opening;
    assert.equal(result.initialFrame?.payload.kind, "snapshot");
    assert.deepEqual(s.hydrationInputs, [200], "only the full transcript is hydrated");
  } finally {
    s.gateway.dispose();
  }
});

test("T-476 concurrent cold opens share one resume flight and one bounded tail read", async () => {
  const resume = deferred<any>();
  let resumeCalls = 0;
  let tailReads = 0;
  const full = transcript(200);
  const gateway = new ConversationV4Gateway({
    sessionExists: () => false,
    emitWireFrame: () => {},
    resumePersistedSession: async () => { resumeCalls += 1; return resume.promise; },
    readPersistedSessionTail: async () => { tailReads += 1; return full.slice(-BOUNDED_TAIL); },
    loadPersistedEvents: async (_sessionId: string, persistedMessages?: any[]) => ({
      events: [], synthesized: true, sourceEventSeq: 0,
      _seen: persistedMessages?.length,
    }),
  } as any, { createLogEpoch: () => "epoch-t476" });
  try {
    const first = gateway.subscribe(params);
    const second = gateway.subscribe({ ...params, connectionId: "client-t476-b" });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.initialFrame?.payload.kind, "snapshot");
    assert.equal(b.initialFrame?.payload.kind, "snapshot");
    assert.equal(resumeCalls, 1, "the second concurrent open must join the existing resume flight");
    assert.equal(tailReads, 1, "the bounded tail is read once per session, not per connection");

    // Commands stay behind AGENT_READY even with two subscribers waiting.
    const commands = gateway.queryCommands({
      commands: [
        { sessionId: SESSION, commandId: "cmd-a" },
        { sessionId: SESSION, commandId: "cmd-b" },
      ],
    });
    let commandsSettled = false;
    void commands.then(() => { commandsSettled = true; });
    await settled();
    assert.equal(commandsSettled, false, "commands must not pass the pending AGENT_READY");
    resume.resolve({ status: "resumed", persistedMessages: full });
    await commands;
    assert.equal(resumeCalls, 1, "AGENT_READY must not re-run the resume");
  } finally {
    gateway.dispose();
  }
});

test("T-476 AGENT_READY refusal surfaces and leaves no phantom readiness", async () => {
  let resumeCalls = 0;
  let fail = true;
  const gateway = new ConversationV4Gateway({
    sessionExists: () => false,
    emitWireFrame: () => {},
    resumePersistedSession: async () => {
      resumeCalls += 1;
      if (fail) throw new Error("runtime activation exploded");
      return { status: "resumed", persistedMessages: s.full };
    },
    // No bounded tail: the open must fall through to the failing full resume.
    loadPersistedEvents: async () => ({ events: [], synthesized: true, sourceEventSeq: 0 }),
  } as any, { createLogEpoch: () => "epoch-t476" });
  const s = { full: transcript(200) };
  try {
    await assert.rejects(
      gateway.subscribe(params),
      /fault\.subscribe\.resumeFailed/,
      "a failed resume must reject the open, never hand back a view frame",
    );
    assert.equal((gateway as any).agentReadySessions.has(SESSION), false, "failed resume must not mark the session agent-ready");
    assert.equal((gateway as any).readyFlights.size, 0, "failed resume must release the readiness flight");

    fail = false;
    const retry = await gateway.subscribe(params);
    assert.equal(retry.initialFrame?.payload.kind, "snapshot", "a later open retries activation instead of trusting stale readiness");
    assert.equal(resumeCalls, 2, "the retry performs a real second resume");
    assert.equal((gateway as any).agentReadySessions.has(SESSION), true);
  } finally {
    gateway.dispose();
  }
});

test("T-476 viewOnly subscription suppresses live deltas until the authoritative rehydrate", async () => {
  const resume = deferred<any>();
  const full = realTranscript(120);
  const emitted: any[] = [];
  const gateway = new ConversationV4Gateway({
    sessionExists: () => false,
    emitWireFrame: (frame: any) => { emitted.push(frame); },
    resumePersistedSession: async () => resume.promise,
    readPersistedSessionTail: async () => full.slice(-BOUNDED_TAIL),
    loadPersistedEvents: async (sessionId: string, persistedMessages?: MessageWithParts[]) => ({
      events: mergeColdConversationEvents({
        memoryEvents: [],
        messages: persistedMessages ?? [],
        sessionId,
      }).events,
      synthesized: true,
      sourceEventSeq: 0,
    }),
  } as any, { createLogEpoch: () => "epoch-t476" });
  try {
    const opened = await gateway.subscribe(params);
    const subscriptionId = opened.ack.subscriptionId;

    // A live runtime fact lands between VIEW_READY and AGENT_READY. The provisional
    // subscription must not accumulate it: its row IDs are not authoritative yet.
    gateway.ingest(SESSION, {
      id: "evt-title-1", sessionId: SESSION, type: "session_title_updated",
      timestamp: new Date(), traceId: "tr-1", sequenceNumber: 1,
      payload: { title: "live title", previousTitle: "", source: "generated" },
    } as any);
    const between = gateway.flushNow(subscriptionId);
    const betweenDeltas = between?.payload.kind === "deltas" ? between.payload.deltas : [];
    assert.deepEqual(betweenDeltas, [], "viewOnly must not forward deltas built on provisional rows");

    resume.resolve({ status: "resumed", persistedMessages: full });
    await gateway.queryCommands({ commands: [{ sessionId: SESSION, commandId: "cmd-ready" }] });
    await settled();

    const publisher = (gateway as any).publishers.get(SESSION);
    const subscription = publisher.subscriptions.get(subscriptionId);
    assert.equal(subscription.viewOnly, false, "AGENT_READY clears viewOnly");
    const resync = emitted
      .map((wire: any) => wire.frame ?? wire)
      .find((frame: any) => frame.subscriptionId === subscriptionId && frame.payload?.kind === "snapshot");
    assert.ok(resync, "AGENT_READY pushes an authoritative snapshot on the open subscription");
    const rows = resync.payload.snapshot.rows.window;
    assert.ok(rows.some((row: any) => row.actions !== undefined), "authoritative rows carry actions again");
  } finally {
    gateway.dispose();
  }
});

// ── Correctness: the bounded first paint IS the full projection's visible tail ──
// Real message→event synthesis (the production path) rather than empty stubs, so
// row identity, ordering and window truncation are all exercised.
import { mergeColdConversationEvents } from "../src/zcode-protocol-v4/cold-event-merge.js";
import type { MessageWithParts } from "@zcode/contracts";

function realTranscript(count: number): MessageWithParts[] {
  const rows: MessageWithParts[] = [];
  for (let index = 0; index < count; index += 1) {
    const id = `msg-${String(index).padStart(4, "0")}`;
    if (index % 2 === 0) {
      rows.push({
        info: {
          id, sessionID: SESSION, role: "user", time: { created: 1000 + index },
          agent: "build", anchor: { origin: "realUser" },
        } as any,
        parts: [{ id: `part-${index}`, sessionID: SESSION, messageID: id, type: "text", text: `question ${index}` } as any],
      });
    } else {
      rows.push({
        info: {
          id, sessionID: SESSION, role: "assistant", parentID: `msg-${String(index - 1).padStart(4, "0")}`,
          time: { created: 1000 + index, completed: 1001 + index },
          mode: "build", agent: "build", path: { cwd: "/w", root: "/w" },
          cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        } as any,
        parts: [{ id: `part-${index}`, sessionID: SESSION, messageID: id, type: "text", text: `answer ${index}` } as any],
      });
    }
  }
  return rows;
}

test("T-475 correctness: bounded VIEW row window equals the full projection's visible tail", async () => {
  const full = realTranscript(200);
  const bounded = full.slice(-BOUNDED_TAIL);
  const resume = deferred<any>();
  const snapshots: any[] = [];
  const gateway = new ConversationV4Gateway({
    sessionExists: () => false,
    emitWireFrame: (frame: any) => {
      if (frame.payload?.kind === "snapshot") snapshots.push(frame.payload.snapshot);
    },
    resumePersistedSession: async () => resume.promise,
    readPersistedSessionTail: async () => bounded,
    loadPersistedEvents: async (sessionId: string, persistedMessages?: MessageWithParts[]) => ({
      events: mergeColdConversationEvents({
        memoryEvents: [],
        messages: persistedMessages ?? [],
        sessionId,
      }).events,
      synthesized: true,
      sourceEventSeq: 0,
    }),
  } as any, { createLogEpoch: () => "epoch-t475" });
  try {
    const view = await gateway.subscribe(params);
    const viewSnapshot = (view.initialFrame as any).payload.snapshot;
    assert.equal(viewSnapshot.rows.window.length, BOUNDED_TAIL);
    assert.ok(viewSnapshot.rows.window.every((row: any) => row.actions === undefined), "provisional VIEW rows must not expose unsafe command actions");

    resume.resolve({ status: "resumed", persistedMessages: full });
    // Commands cannot pass AGENT_READY until the full transcript is projected.
    await gateway.queryCommands({ commands: [{ sessionId: SESSION, commandId: "cmd-order" }] });
    await settled();

    const fullSnapshot = (gateway as any).publishers.get(SESSION).getSnapshot();
    const content = (rows: any[]) =>
      rows.map((row) => ({
        kind: row.kind,
        entityId: row.entityId,
        productTurnId: row.productTurnId,
        text: row.text,
        state: row.state,
        origin: row.origin,
      }));
    assert.deepEqual(
      content(fullSnapshot.rows.window.slice(-BOUNDED_TAIL)),
      content(viewSnapshot.rows.window),
      "bounded VIEW must carry the full projection's tail content",
    );

    // AGENT_READY restores what the provisional VIEW deliberately withheld: the
    // open subscription is no longer viewOnly, so its next frame is a full
    // snapshot carrying the authoritative row IDs and row actions again.
    const subscription = [...(gateway as any).publishers.get(SESSION).subscriptions.values()][0];
    assert.equal(subscription.viewOnly, false, "full rehydrate must clear the provisional viewOnly flag");
    const restored = (gateway as any).publishers.get(SESSION).getWireSnapshot();
    assert.ok(
      restored.rows.window.some((row: any) => row.actions !== undefined),
      "authoritative snapshot must expose row actions again after AGENT_READY",
    );
  } finally {
    gateway.dispose();
  }
});
