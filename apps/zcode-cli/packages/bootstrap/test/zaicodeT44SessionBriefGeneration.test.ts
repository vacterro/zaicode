import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  InMemorySessionEventStore,
  createMessageId,
  createPartId,
  createProjectId,
  createRootTraceContext,
  createSessionId,
  type HookInput,
  type SessionId,
} from "@zcode/contracts";
import { SqliteSessionStore } from "@zcode/adapters";
import { AgentRuntime } from "../../core/src/runtime/agent-runtime.js";
import { InMemoryHookRunner } from "../../core/src/hooks/runner.js";
import {
  withSessionStartAfterCompaction,
  withoutSessionStartHookContext,
} from "../../core/src/runtime/methods/session-start-generation.js";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.js";
import type { RuntimeMessageEntry } from "../../core/src/agent/message-history.js";

// T44: the SAIPEN brief disappeared after CLEAR and after compaction until an
// app restart. The SessionStart hook ran once per runtime; CLEAR and compaction
// rebuild the conversation inside the same runtime and session id, so the brief
// was cut away and never delivered again.

const SESSION_START = "SessionStart hook additional context: ";

/** A SessionStart hook that answers with the brief as it stands now (goal and memory can change). */
function briefHooks() {
  const sources: string[] = [];
  const state = { brief: "BRIEF goal-1", fail: undefined as Error | undefined };
  const runner = {
    async run(input: HookInput) {
      if (input.hookEventName !== "SessionStart") return { additionalContexts: [] };
      sources.push(input.source);
      if (state.fail) throw state.fail;
      return { additionalContexts: [state.brief] };
    },
  };
  return { runner, sources, state };
}

async function storeWithOneExchange(dir: string, sessionId: SessionId, n: number, store?: SqliteSessionStore) {
  const db = store ?? new SqliteSessionStore({ dbPath: join(dir, "db.sqlite") });
  if (!store) {
    await db.createSession({
      id: sessionId,
      projectID: createProjectId("proj_t44"),
      slug: "t44",
      directory: dir,
      title: "T44 brief",
      version: "1.0.0",
    });
  }
  const user = createMessageId(`msg_${n}0_user`);
  const assistant = createMessageId(`msg_${n}1_asst`);
  await db.saveMessage({ id: user, sessionID: sessionId, role: "user", time: { created: n * 1000 } } as never);
  await db.savePart({ id: createPartId(`prt_${n}0`), sessionID: sessionId, messageID: user, type: "text", text: `hello ${n}` });
  await db.saveMessage({
    id: assistant,
    sessionID: sessionId,
    role: "assistant",
    parentID: user,
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: n * 1000 + 10, completed: n * 1000 + 20 },
  } as never);
  await db.savePart({ id: createPartId(`prt_${n}1`), sessionID: sessionId, messageID: assistant, type: "text", text: `world ${n}` });
  return db;
}

function runtimeWith(dir: string, sessionId: SessionId, store: SqliteSessionStore, runner: object) {
  const runtime = new AgentRuntime(sessionId, {} as never, {
    eventStore: new InMemorySessionEventStore(),
    hookRunner: runner,
    sessionStore: store,
    workingDirectory: dir,
    workspaceRoot: dir,
  } as never);
  return runtime as unknown as AgentRuntimeInternal & AgentRuntime;
}

/** What turn.ts does at every turn start: run SessionStart (once per context generation) and inject it. */
async function turnStart(runtime: AgentRuntimeInternal, sessionId: SessionId) {
  const result = await runtime.runSessionStartHooks("startup", createRootTraceContext(sessionId));
  runtime.injectHookAdditionalContextIntoMessageHistory("SessionStart", result.additionalContexts);
}

function briefsIn(entries: readonly RuntimeMessageEntry[]): string[] {
  return entries.flatMap((entry) =>
    entry.kind === "attachment" && entry.content.startsWith(SESSION_START) ? [entry.content] : [],
  );
}

function briefs(runtime: AgentRuntimeInternal): string[] {
  return briefsIn(runtime.messageHistory.borrowReadOnlyRuntimeEntries());
}

test("T44: CLEAR starts a new context generation that gets the current brief exactly once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-t44-clear-"));
  const sessionId = createSessionId("sess_t44_clear");
  const store = await storeWithOneExchange(dir, sessionId, 1);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hooks = briefHooks();
  const runtime = runtimeWith(dir, sessionId, store, hooks.runner);

  await turnStart(runtime, sessionId);
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["startup"], "fresh session: one SessionStart, not one per turn");
  assert.equal(briefs(runtime).length, 1);

  const cleared = await runtime.rewindConversationToStart({ events: [], traceContext: createRootTraceContext(sessionId) });
  assert.ok(cleared, "CLEAR cut the conversation");
  assert.equal(briefs(runtime).length, 0, "the cut history no longer carries the brief");

  hooks.state.brief = "BRIEF goal-2";
  await turnStart(runtime, sessionId);
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["startup", "clear"], "pre-fix: the brief never came back after CLEAR");
  assert.equal(briefs(runtime).length, 1, "exactly once in the new generation");
  assert.match(briefs(runtime)[0]!, /BRIEF goal-2/, "the current brief, not the one from before CLEAR");

  // A second CLEAR on an already empty conversation changes nothing: the brief stays, no second run.
  const again = await runtime.rewindConversationToStart({ events: [], traceContext: createRootTraceContext(sessionId) });
  assert.equal(again, null);
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["startup", "clear"]);
  assert.equal(briefs(runtime).length, 1);

  // Work after the CLEAR, then CLEAR again: a new generation, one more brief.
  await storeWithOneExchange(dir, sessionId, 2, store);
  await runtime.rewindConversationToStart({ events: [], traceContext: createRootTraceContext(sessionId) });
  hooks.state.brief = "BRIEF goal-3";
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["startup", "clear", "clear"]);
  assert.deepEqual(briefs(runtime).map((text) => /BRIEF goal-\d/.exec(text)?.[0]), ["BRIEF goal-3"]);
});

test("T44: a rewind (edit/retry) rebuilds history from the store and reports SessionStart resume", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-t44-rewind-"));
  const sessionId = createSessionId("sess_t44_rewind");
  const store = await storeWithOneExchange(dir, sessionId, 1);
  await storeWithOneExchange(dir, sessionId, 2, store);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hooks = briefHooks();
  const runtime = runtimeWith(dir, sessionId, store, hooks.runner);
  await turnStart(runtime, sessionId);

  const rewound = await runtime.rewindConversationToMessage({
    events: [],
    targetMessageId: createMessageId("msg_20_user"),
    traceContext: createRootTraceContext(sessionId),
  });
  assert.equal(rewound.keptMessageCount > 0, true, "the first exchange is kept");
  assert.equal(briefs(runtime).length, 0);
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["startup", "resume"]);
  assert.equal(briefs(runtime).length, 1);
});

/**
 * What compactActiveConversation does, without a model: the history becomes the
 * context prefix, a summary and the recent entries it keeps -- here including the
 * old brief, which a compaction may keep when it was recent.
 */
function fakeCompaction(runtime: AgentRuntimeInternal, outcome: "compacted" | "skipped" = "compacted") {
  return async function (this: AgentRuntimeInternal) {
    const kept = runtime.messageHistory.borrowReadOnlyRuntimeEntries().filter((entry) => entry.kind === "attachment");
    const summary: RuntimeMessageEntry = { message: { role: "user", content: "summary" }, metadata: { source: "legacy_synthetic" } };
    const entries = [summary, ...kept];
    if (outcome === "compacted") runtime.messageHistory.replaceMessages(entries);
    return { displayText: "Compacted", entries, outcome, tokenCount: 1 };
  } as never;
}

test("T44: after a compaction the next model step of the same turn has the current brief, once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-t44-compact-"));
  const sessionId = createSessionId("sess_t44_compact");
  const store = await storeWithOneExchange(dir, sessionId, 1);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hooks = briefHooks();
  const runtime = runtimeWith(dir, sessionId, store, hooks.runner);
  await turnStart(runtime, sessionId);
  assert.equal(briefs(runtime).length, 1);

  hooks.state.brief = "BRIEF memory-updated";
  const compact = withSessionStartAfterCompaction(fakeCompaction(runtime));
  const trace = createRootTraceContext(sessionId);
  const result = await compact.call(runtime, undefined, trace, [], {});
  // What autoCompactIfNeeded / reactiveCompactAfterContextExceeded hand to the running turn.
  const turnRequestState = { entries: [...result.entries] };
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["startup", "compact"], "pre-fix: no SessionStart after compaction");
  assert.equal(briefsIn(turnRequestState.entries).length, 1, "the running turn's next request carries it");
  assert.match(briefsIn(turnRequestState.entries)[0]!, /BRIEF memory-updated/);
  assert.equal(briefs(runtime).length, 1, "the canonical history holds the current brief only");
  assert.match(briefs(runtime)[0]!, /BRIEF memory-updated/);

  // A second compaction is a second generation; a skipped one changes nothing.
  hooks.state.brief = "BRIEF goal-2";
  await compact.call(runtime, undefined, trace, [], {});
  await withSessionStartAfterCompaction(fakeCompaction(runtime, "skipped")).call(runtime, undefined, trace, [], {});
  assert.deepEqual(hooks.sources, ["startup", "compact", "compact"]);
  assert.deepEqual(briefs(runtime).map((text) => /BRIEF [\w-]+/.exec(text)?.[0]), ["BRIEF goal-2"]);
});

test("T44: a failing SessionStart hook after compaction is logged, a cancelled one stays cancelled", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-t44-fail-"));
  const sessionId = createSessionId("sess_t44_fail");
  const store = await storeWithOneExchange(dir, sessionId, 1);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hooks = briefHooks();
  const runtime = runtimeWith(dir, sessionId, store, hooks.runner);
  const warnings: unknown[] = [];
  (runtime as unknown as { logger: object }).logger = {
    warn: (_message: string, context: { event?: unknown }) => warnings.push(context.event),
    info: () => undefined,
    debug: () => undefined,
    error: () => undefined,
  };
  const trace = createRootTraceContext(sessionId);
  const compact = withSessionStartAfterCompaction(fakeCompaction(runtime));

  hooks.state.fail = new Error("saipen brief failed: exit 2");
  const result = await compact.call(runtime, undefined, trace, [], {});
  assert.equal(result.outcome, "compacted", "the compaction itself still succeeded");
  assert.deepEqual(warnings, ["session_start.compact_restore_failed"]);
  assert.equal(briefsIn(result.entries).length, 0, "no brief is invented when the hook failed");
  hooks.state.fail = undefined;
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["compact", "compact"], "the next turn takes the owed brief up, no restart");
  assert.equal(briefs(runtime).length, 1);

  // Stop pressed while the hook runs after a compaction: nothing was delivered, so it is still owed.
  const controller = new AbortController();
  controller.abort(new Error("turn cancelled"));
  hooks.state.fail = new Error("cut off");
  await assert.rejects(compact.call(runtime, undefined, trace, [], { abortSignal: controller.signal }));
  assert.equal(briefs(runtime).length, 0, "the compacted history lost the old brief");
  hooks.state.fail = undefined;
  await turnStart(runtime, sessionId);
  await turnStart(runtime, sessionId);
  assert.deepEqual(hooks.sources, ["compact", "compact", "compact", "compact"]);
  assert.equal(briefs(runtime).length, 1, "pre-review: a cut-off run left the generation without a brief");
});

test("T44: the real runner retries a failed managed brief without repeating other hooks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-t44-brief-retry-"));
  const sessionId = createSessionId("sess_t44_brief_retry");
  const store = await storeWithOneExchange(dir, sessionId, 1);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let projectCalls = 0;
  let admitted = true;
  let unavailable = true;
  const sources: string[] = [];
  const runner = new InMemoryHookRunner({ hooks: [
    {
      event: "SessionStart",
      callback() {
        projectCalls++;
        return { additionalContext: "PROJECT-HOOK" };
      },
    },
    {
      event: "SessionStart",
      matcher: "compact",
      saipen: true,
      retrySessionStartOnFailure: true,
      admission: () => ({ allowed: admitted }),
      callback(input) {
        sources.push(input.source ?? "missing");
        if (unavailable) throw new Error("temporarily unavailable");
        return { additionalContext: "SAIPEN-BRIEF" };
      },
    },
  ] });
  const runtime = runtimeWith(dir, sessionId, store, runner);
  const compact = withSessionStartAfterCompaction(fakeCompaction(runtime));
  const trace = createRootTraceContext(sessionId);
  const first = await compact.call(runtime, undefined, trace, [], {});
  assert.match(briefsIn(first.entries).join("\n"), /PROJECT-HOOK/);
  assert.doesNotMatch(briefsIn(first.entries).join("\n"), /SAIPEN-BRIEF/);

  unavailable = false;
  await turnStart(runtime, sessionId);
  await turnStart(runtime, sessionId);
  assert.deepEqual(sources, ["compact", "compact"]);
  assert.equal(projectCalls, 1);
  const contexts = briefs(runtime).join("\n");
  assert.equal(contexts.match(/PROJECT-HOOK/g)?.length, 1);
  assert.equal(contexts.match(/SAIPEN-BRIEF/g)?.length, 1);

  unavailable = true;
  await compact.call(runtime, undefined, trace, [], {});
  unavailable = false;
  admitted = false;
  await turnStart(runtime, sessionId);
  assert.deepEqual(sources, ["compact", "compact", "compact"], "the retry rechecks admission");
  assert.equal(projectCalls, 2);
  assert.doesNotMatch(briefs(runtime).join("\n"), /SAIPEN-BRIEF/);
});

test("T44: only the SessionStart entry is dropped from what a compaction keeps", () => {
  const keep: RuntimeMessageEntry[] = [
    { kind: "attachment", content: "Stop hook additional context: \n#1\nkeep going", metadata: { source: "hook_context" } },
    { kind: "attachment", content: "SessionStart hook additional context: \n#1\nsaid by the user", metadata: { source: "real_user" } as never },
    { message: { role: "user", content: "SessionStart hook additional context: typed by the operator" }, metadata: { source: "real_user" } },
  ];
  const old: RuntimeMessageEntry = {
    kind: "attachment",
    content: "SessionStart hook additional context: \n#1\nBRIEF goal-1",
    metadata: { source: "hook_context" },
  };
  assert.deepEqual(withoutSessionStartHookContext([old, ...keep]), keep);
});

test("T44: every compaction and every conversation rewind of the runtime begins a generation", () => {
  const compact = (AgentRuntime.prototype as unknown as { compactActiveConversation: { name: string } })
    .compactActiveConversation;
  assert.equal(compact.name, "compactWithSessionStart", "manual, auto and reactive compaction share this method");
  const rewind = readFileSync(join(import.meta.dirname, "../../core/src/runtime/methods/rewind-message.ts"), "utf8");
  assert.match(rewind, /beginSessionContextGeneration\(this, options\.contextSource\)/);
  assert.match(rewind, /contextSource: evaluation\.reason === "conversation_cleared" \? "clear" : "resume"/);
});
