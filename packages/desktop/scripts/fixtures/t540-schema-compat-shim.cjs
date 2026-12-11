#!/usr/bin/env node
/**
 * T-540 producer shim (SRC-386): a harness-owned ZCode Protocol stdio proxy.
 *
 * SRC-386/T-540 asks for a *packaged* T-535 logical-schema compatibility
 * recovery acceptance: an old producer publishes a strict-invalid logical
 * frame, a compatible same-wire producer then recovers, with bounded
 * reconnects and zero duplicate effects. The shipped consumer (renderer
 * assembler + ConversationProjectionStore) must run unmodified, so the drift
 * is injected at the only boundary a harness owns: the stdio link between the
 * packaged desktop main process and the bundled CLI it spawns
 * (`ZCODE_AGENT_SERVER_COMMAND`, packages/services/src/zcode-agent/zcodeAgentProcessManager.ts).
 *
 * Behavior:
 *   - spawns the real CLI (`ZCODE_T540_CLI` + args, default `zcode.cjs app-server --stdio`)
 *     and forwards every line byte-faithfully in both directions;
 *   - buffers `v4/conversation/frame` fragments per logicalFrameId, reassembles
 *     the logical frame, and, while the drift is active, injects the exact
 *     T-535 producer-drift shape — an extra key inside the strict nested
 *     `errorAttribution` slot — then re-emits the frame as one `complete` wire
 *     frame (the assembler accepts complete frames; the fragment set is dropped);
 *   - drift state is re-read from `ZCODE_T540_SHIM_STATE` before each snapshot,
 *     so the harness can flip old-producer -> compatible-producer live;
 *   - logs every protocol message to `ZCODE_T540_SHIM_LOG` (JSONL) and writes
 *     its own PID to `ZCODE_T540_SHIM_PID_FILE` so the harness can restart the
 *     runtime through the desktop's own agent-respawn path (kill by PID of the
 *     process this script started);
 *   - never touches the operator profile; it runs inside the packaged app the
 *     harness launched on a disposable profile.
 *
 * Usage:
 *   node t540-schema-compat-shim.cjs app-server --stdio   # desktop spawns this
 *   node t540-schema-compat-shim.cjs --selftest           # assert the script, exit 0/1
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const V4_WIRE_PROTOCOL_VERSION = 3;
const DRIFT_KEY = "leakedProducerField";

function readStateFile(statePath) {
  if (!statePath) return { drift: false, log: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { drift: parsed.drift === true, log: parsed.log !== false };
  } catch {
    return { drift: false, log: false };
  }
}

/** The T-535 producer drift: an extra key inside the strict nested attribution slot. */
function driftSnapshotFrame(frame) {
  const control = frame?.payload?.snapshot?.control;
  if (!control || typeof control !== "object") return frame;
  return {
    ...frame,
    payload: {
      ...frame.payload,
      snapshot: {
        ...frame.payload.snapshot,
        control: {
          ...control,
          lastError: {
            code: "stream_error",
            message: "Model stream terminated unexpectedly",
            recoverable: true,
            at: 1731500000123,
            source: "provider",
            attribution: { [DRIFT_KEY]: "red" },
          },
        },
      },
    },
  };
}

function frameHasDrift(frame) {
  return Boolean(frame?.payload?.snapshot?.control?.lastError?.attribution?.[DRIFT_KEY]);
}

/** Fragments of one logical frame, keyed by producer logicalFrameId. */
function fragmentStore() {
  const byId = new Map();
  return {
    add(wire) {
      const key = `${wire.topic}\u0000${wire.logicalFrameId}`;
      let entry = byId.get(key);
      if (!entry) {
        entry = { fragments: new Map(), count: wire.fragmentCount };
        byId.set(key, entry);
      }
      entry.fragments.set(wire.fragmentIndex, wire);
      if (entry.fragments.size >= entry.count) {
        byId.delete(key);
        const ordered = [...entry.fragments.keys()]
          .sort((a, b) => a - b)
          .map((index) => Buffer.from(entry.fragments.get(index).dataBase64, "base64"));
        return { ok: true, bytes: Buffer.concat(ordered), wire };
      }
      return { ok: false };
    },
    size: () => byId.size,
  };
}

function createShim(env = process.env) {
  const statePath = env.ZCODE_T540_SHIM_STATE;
  const logPath = env.ZCODE_T540_SHIM_LOG;
  const pidFile = env.ZCODE_T540_SHIM_PID_FILE;
  const fragments = fragmentStore();
  const counts = {
    producerLines: 0,
    consumerLines: 0,
    framesSeen: 0,
    framesDrifted: 0,
    subscribeRequests: 0,
  };
  const logEntries = [];
  function logEvent(entry) {
    logEntries.push({ t: Date.now(), ...entry });
    if (!logPath) return;
    try {
      fs.appendFileSync(logPath, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
    } catch {
      /* the protocol log must never break the passthrough */
    }
  }
  if (pidFile) {
    try {
      fs.writeFileSync(pidFile, `${process.pid}\n`);
    } catch {
      /* best effort */
    }
  }

  const command = env.ZCODE_T540_CLI;
  const commandArgs = (env.ZCODE_T540_CLI_ARGS ?? "app-server --stdio")
    .split(" ")
    .filter(Boolean);

  let child = null;
  let downstream = null;

  function forwardRaw(stream, chunk) {
    if (stream && !stream.destroyed) stream.write(chunk);
  }

  /** Producer -> consumer line. Returns the (possibly rewritten) line or null. */
  function handleProducerLine(line) {
    counts.producerLines += 1;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return line;
    }
    if (message?.method === "v4/conversation/frame") {
      counts.framesSeen += 1;
      const wire = message.params ?? {};
      if (wire.kind === "fragment") {
        const assembled = fragments.add(wire);
        if (!assembled.ok) return null; // stashed until the logical frame is complete
        const logical = JSON.parse(assembled.bytes.toString("utf8"));
        const state = readStateFile(statePath);
        const drifted = state.drift && !frameHasDrift(logical);
        const outFrame = drifted ? driftSnapshotFrame(logical) : logical;
        if (drifted) counts.framesDrifted += 1;
        logEvent({
          dir: "producer",
          method: "v4/conversation/frame",
          kind: "fragment-set",
          topic: wire.topic,
          subscriptionId: wire.subscriptionId,
          drifted,
        });
        return `${JSON.stringify({
          method: "v4/conversation/frame",
          params: {
            wireVersion: V4_WIRE_PROTOCOL_VERSION,
            kind: "complete",
            deliveryKind: wire.deliveryKind,
            logicalFrameId: wire.logicalFrameId,
            logicalFrameOrdinal: wire.logicalFrameOrdinal,
            topic: wire.topic,
            subscriptionId: wire.subscriptionId,
            frame: outFrame,
          },
        })}\n`;
      }
      // kind === "complete": drift applies to the inline logical frame.
      const state = readStateFile(statePath);
      const drifted = state.drift && !frameHasDrift(wire.frame);
      if (drifted) {
        counts.framesDrifted += 1;
        message = {
          method: "v4/conversation/frame",
          params: { ...wire, frame: driftSnapshotFrame(wire.frame) },
        };
      }
      logEvent({
        dir: "producer",
        method: "v4/conversation/frame",
        kind: wire.kind,
        topic: wire.topic,
        subscriptionId: wire.subscriptionId,
        drifted,
      });
      return `${JSON.stringify(message)}\n`;
    }
    if (typeof message?.method === "string") {
      logEvent({ dir: "producer", method: message.method, id: message.id ?? null });
    }
    return line;
  }

  /** Consumer -> producer line: counted, forwarded byte-faithfully. */
  function handleConsumerLine(line) {
    counts.consumerLines += 1;
    try {
      const message = JSON.parse(line);
      if (message?.method === "v4/conversation/subscribe") {
        counts.subscribeRequests += 1;
        logEvent({ dir: "consumer", method: "v4/conversation/subscribe" });
      } else if (typeof message?.method === "string") {
        logEvent({ dir: "consumer", method: message.method, id: message.id ?? null });
      }
    } catch {
      /* non-JSON producer line: forward verbatim */
    }
    return line;
  }

  function makeLineSplitter(onLine) {
    let buffer = "";
    return (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        onLine(line);
      }
    };
  }

  function start(spawnFn = spawn) {
    child = spawnFn(command, commandArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    });
    child.stdout.on("data", makeLineSplitter((line) => {
      const out = handleProducerLine(line);
      if (out !== null) forwardRaw(downstream, out);
    }));
    child.stderr.on("data", (chunk) => forwardRaw(process.stderr, chunk));
    child.on("exit", (code, signal) => {
      logEvent({ dir: "producer", method: "__exit", code, signal });
      process.exitCode = code ?? 1;
    });
    process.stdin.on("data", makeLineSplitter((line) => {
      const out = handleConsumerLine(line);
      forwardRaw(child.stdin, out);
    }));
    process.stdin.on("end", () => {
      try {
        child.stdin.end();
      } catch {
        /* child may already be gone */
      }
    });
  }

  return {
    start,
    attachStreams(downstreamStream) {
      downstream = downstreamStream;
    },
    handleProducerLine,
    handleConsumerLine,
    counts,
    logEntries,
    get child() {
      return child;
    },
    fragmentCount: () => fragments.size(),
  };
}

module.exports = {
  createShim,
  driftSnapshotFrame,
  frameHasDrift,
  DRIFT_KEY,
  V4_WIRE_PROTOCOL_VERSION,
};

if (require.main === module && process.argv.includes("--selftest")) {
  const assert = require("node:assert/strict");
  const { createShim, driftSnapshotFrame, frameHasDrift } = module.exports;
  const baseFrame = {
    topic: "conversation/sess_x",
    subscriptionId: "sub-1",
    fromSeq: 0,
    toSeq: 1,
    sentAt: 1731500000123,
    payload: {
      kind: "snapshot",
      snapshot: { control: { phase: "idle", lastError: null }, rows: { window: [] } },
    },
  };
  const drifted = driftSnapshotFrame(baseFrame);
  assert.equal(
    frameHasDrift(drifted),
    true,
    "the drift must land inside the strict nested attribution slot",
  );
  assert.equal(frameHasDrift(baseFrame), false, "an untouched frame carries no drift");
  assert.deepEqual(
    drifted.payload.snapshot.rows,
    baseFrame.payload.snapshot.rows,
    "only the targeted slot may change",
  );

  const stateDir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "t540-shim-"));
  const statePath = path.join(stateDir, "state.json");
  const logPath = path.join(stateDir, "protocol.jsonl");
  fs.writeFileSync(statePath, JSON.stringify({ drift: true }));

  const shim = createShim({
    ZCODE_T540_SHIM_STATE: statePath,
    ZCODE_T540_SHIM_LOG: logPath,
  });
  const producerLine = (wire) =>
    JSON.stringify({
      method: "v4/conversation/frame",
      params: {
        wireVersion: V4_WIRE_PROTOCOL_VERSION,
        kind: "fragment",
        deliveryKind: "initial",
        logicalFrameId: "lf-1",
        logicalFrameOrdinal: 1,
        topic: "conversation/sess_x",
        subscriptionId: "sub-1",
        fragmentIndex: wire.index,
        fragmentCount: 2,
        logicalBytes: wire.logicalBytes,
        checksum: wire.checksum,
        dataBase64: wire.dataBase64,
      },
    });
  const logicalBytes = Buffer.from(JSON.stringify(baseFrame), "utf8");
  const half = Math.ceil(logicalBytes.byteLength / 2);
  const partA = shim.handleProducerLine(
    producerLine({
      index: 0,
      logicalBytes: logicalBytes.byteLength,
      checksum: { algorithm: "crc32", value: "00000000" },
      dataBase64: logicalBytes.subarray(0, half).toString("base64"),
    }),
  );
  assert.equal(partA, null, "an incomplete fragment set stays stashed");
  const partB = shim.handleProducerLine(
    producerLine({
      index: 1,
      logicalBytes: logicalBytes.byteLength,
      checksum: { algorithm: "crc32", value: "00000000" },
      dataBase64: logicalBytes.subarray(half).toString("base64"),
    }),
  );
  const reassembled = JSON.parse(partB);
  assert.equal(reassembled.params.kind, "complete");
  assert.equal(
    frameHasDrift(reassembled.params.frame),
    true,
    "the reassembled snapshot must carry the drift",
  );

  fs.writeFileSync(statePath, JSON.stringify({ drift: false }));
  const clean = shim.handleProducerLine(
    JSON.stringify({
      method: "v4/conversation/frame",
      params: { wireVersion: V4_WIRE_PROTOCOL_VERSION, kind: "complete", deliveryKind: "initial", logicalFrameId: "lf-2", logicalFrameOrdinal: 2, topic: "conversation/sess_x", subscriptionId: "sub-1", frame: baseFrame },
    }),
  );
  const cleanParsed = JSON.parse(clean);
  assert.equal(
    frameHasDrift(cleanParsed.params.frame),
    false,
    "the compatible producer forwards the frame unchanged",
  );

  const subscribe = shim.handleConsumerLine(
    JSON.stringify({ id: 7, method: "v4/conversation/subscribe", params: { topic: "conversation/sess_x" } }),
  );
  assert.equal(JSON.parse(subscribe).id, 7, "consumer lines pass through byte-faithfully");
  assert.equal(shim.counts.subscribeRequests, 1);

  assert.equal(shim.fragmentCount(), 0, "the fragment stash must be empty after assembly");
  console.log("t540-schema-compat-shim selftest: ok");
}
