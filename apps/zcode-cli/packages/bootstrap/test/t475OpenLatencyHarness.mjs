// T-475 manual latency harness (not part of `node --test`; run explicitly).
// Measures the real in-process cold-open path on a synthetic persisted transcript:
//   BASELINE: no bounded tail hook -> first frame waits for the full AGENT_READY.
//   FIXED:    bounded tail hook  -> first frame (VIEW) vs full AGENT_READY.
// Usage: node --import tsx test/t475OpenLatencyHarness.mjs   (N=2000 ITER=10)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { conversationTopic, PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.js";
import { ConversationV4Gateway } from "../src/zcode-protocol-v4/v4-gateway.js";
import { mergeColdConversationEvents } from "../src/zcode-protocol-v4/cold-event-merge.js";

const N = Number(process.env.N ?? 2000);
const ITER = Number(process.env.ITER ?? 10);
const SESSION = "sess-t475-perf";
const PAYLOAD = "x".repeat(4_000);

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), "zcode-t475-perf-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  store.createSession({ id: SESSION, projectID: "proj", slug: "perf", directory: root, title: "perf", version: "bench" });
  return { store, root };
}

async function seed(store) {
  for (let i = 0; i < N; i += 1) {
    const id = `msg_${String(i).padStart(6, "0")}`;
    const created = 1_000 + i;
    const even = i % 2 === 0;
    await store.saveMessage(even
      ? { id, sessionID: SESSION, role: "user", time: { created }, agent: "build", anchor: { origin: "realUser" } }
      : { id, sessionID: SESSION, role: "assistant", parentID: `msg_${String(i - 1).padStart(6, "0")}`,
          time: { created, completed: created + 1 }, mode: "build", agent: "build", path: { cwd: "/w", root: "/w" },
          cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } });
    await store.savePart({ id: `p_${i}`, messageID: id, sessionID: SESSION, type: "text", text: even ? `q ${i} ${PAYLOAD}` : `a ${i} ${PAYLOAD}`, time: { created } });
  }
}

function gatewayFor(store, { bounded }) {
  const frames = [];
  const g = new ConversationV4Gateway({
    sessionExists: () => false,
    emitWireFrame: (f) => frames.push(f),
    resumePersistedSession: async () => ({ status: "resumed", persistedMessages: undefined }),
    ...(bounded
      ? { readPersistedSessionTail: async () => store.messages({ sessionID: SESSION, limit: PROTOCOL_V4_LIMITS.snapshotTailWindowRows }) }
      : {}),
    loadPersistedEvents: async (sessionId, messages) => {
      const rows = messages ?? await store.messages({ sessionID: SESSION });
      return { events: mergeColdConversationEvents({ memoryEvents: [], messages: rows, sessionId }).events, synthesized: true, sourceEventSeq: 0 };
    },
    onError: () => {},
  }, { createLogEpoch: () => "epoch-perf" });
  return g;
}

async function once(store, { bounded }) {
  const g = gatewayFor(store, { bounded });
  try {
    const openedAt = performance.now();
    const first = await g.subscribe({
      topic: conversationTopic(SESSION),
      connectionId: "c-perf",
      clientMode: "desktop-continuous",
      base: undefined,
    });
    const firstContentMs = performance.now() - openedAt;
    const rows = first.initialFrame?.payload?.snapshot?.rows?.window?.length ?? 0;
    await g.queryCommands({ commands: [{ sessionId: SESSION, commandId: "c-perf-1" }] });
    const agentReadyMs = performance.now() - openedAt;
    return { firstContentMs, agentReadyMs, rows };
  } finally {
    g.dispose();
  }
}

function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  return { p50: Math.round(at(50)), p95: Math.round(at(95)), p99: Math.round(at(99)), max: Math.round(s.at(-1)) };
}

const { store, root } = makeStore();
try {
  const seedStart = performance.now();
  await seed(store);
  const seedMs = Math.round(performance.now() - seedStart);
  const bytes = (await store.messages({ sessionID: SESSION })).reduce(
    (sum, m) => sum + m.parts.reduce((n, p) => n + (p.text?.length ?? 0), 0), 0);
  const out = { N, ITER, seedMs, transcriptMB: Math.round(bytes / 1e6), boundedRows: PROTOCOL_V4_LIMITS.snapshotTailWindowRows };
  for (const mode of ["baseline", "fixed"]) {
    const bounded = mode === "fixed";
    const runs = [];
    for (let i = 0; i < ITER; i += 1) runs.push(await once(store, { bounded }));
    out[mode] = {
      firstContentMs: stats(runs.map((r) => r.firstContentMs)),
      agentReadyMs: stats(runs.map((r) => r.agentReadyMs)),
      firstRows: runs[0].rows,
    };
  }
  out.speedup = {
    firstContentP50: (out.baseline.firstContentMs.p50 / Math.max(1, out.fixed.firstContentMs.p50)).toFixed(1),
    firstContentP95: (out.baseline.firstContentMs.p95 / Math.max(1, out.fixed.firstContentMs.p95)).toFixed(1),
  };
  console.log(JSON.stringify(out, null, 1));
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
