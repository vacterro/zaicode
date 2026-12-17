import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

/**
 * T-826: one supervisor took over the retry watch's work (T-505) and left its questions behind.
 * With Auto Retry off a failed turn was still sent again, a session a crash had cut off weeks ago
 * was continued in spite of the setting, and a repair nobody could compute ended in silence under
 * a notice that promised a retry.
 */

(globalThis as { __ZAICODE_PRODUCT_MODE__?: boolean }).__ZAICODE_PRODUCT_MODE__ = true;
const stored = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() {
    return stored.size;
  },
  key: (index: number) => [...stored.keys()][index] ?? null,
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
};

const { classifyZaicodeProjectIdle, dispatchBackgroundRecovery, getZaicodeRecoveryStatus } = await import(
  "../src/zaicode/zaicodeBackgroundSupervisor.js"
);
const { forgetSettledZaicodeFailures, isZaicodeNoRoute, zaicodeRecoveryHold } = await import(
  "../src/zaicode/zaicodeRecoverySwitch.js"
);
const { bumpZaicodeAutoRetryAttempt, zaicodeAutoRetryAttempts } = await import("../src/zaicode/zaicodeAutoRetry.js");
const { zaicodeInvalidRequestFailure } = await import("../src/zaicode/zaicodeRetrySafety.js");
const { useZaicodeUiPrefs } = await import("../src/zaicode/zaicodeUiPrefs.js");
const { useZaicodeAutoGoal } = await import("../src/zaicode/zaicodeAutoGoal.js");
type Brief = Parameters<typeof getZaicodeRecoveryStatus>[0];

const HOUR = 3_600_000;
const brief = (over: Partial<Brief> = {}): Brief => ({
  sessionId: "s1",
  projectKey: "p1",
  title: "t",
  workspacePath: "/w",
  running: false,
  waiting: false,
  failed: false,
  interrupted: false,
  manuallyStopped: false,
  crashCut: false,
  updatedAt: Date.now(),
  model: "stub/one",
  unreadAt: null,
  goalStatus: null,
  goalObjective: null,
  queue: null,
  failure: undefined,
  ...over,
});
const dropped = (over: Partial<Brief> = {}): Brief =>
  brief({
    failed: true,
    failure: { code: "stream_error", reason: "network_error", at: 1, retryable: true, streamOutputCommitted: false },
    ...over,
  } as Partial<Brief>);
const refused = (words: string, over: Partial<Brief> = {}): Brief =>
  brief({
    failed: true,
    failure: {
      code: "invalid_request_error",
      reason: "invalid_request",
      providerErrorCode: "invalid_request_error",
      providerErrorMessage: words,
      providerId: "stub",
      modelId: "one",
      statusCode: 400,
      at: 1,
      retryable: false,
      streamOutputCommitted: false,
    },
    ...over,
  } as Partial<Brief>);
const REASONING = "unsupported request parameter: reasoning_effort is not supported by this model";

const model = (providerId: string, modelId: string, values = ["off", "low", "medium", "high"], baseUrl?: string) => ({
  providerId,
  ...(baseUrl ? { config: { api: { baseUrl } } } : {}),
  models: [
    {
      modelId,
      config: {
        properties: { supportsToolCall: true, contextWindow: 128_000 },
        optionSpecs: { reasoningLevel: { values } },
      },
    },
  ],
});
// T-52: another model is taken by itself only on the operator's direct free route.
const FREE = "deepseek/deepseek-v4.1-flash-1214-free";
const free = (values?: string[]) => model("other", FREE, values, "https://api.tokenrouter.com/v1");
const OTHER = { providerId: "other", modelId: FREE, options: { reasoningLevel: "high" } };
const only = { providers: [model("stub", "one")] };
const two = { providers: [model("stub", "one"), free()] };
/** A second model of unknown price: never a fallback by itself. */
const paid = { providers: [model("stub", "one"), model("other", "two")] };

// Every sweep is a newer one, so the lease of the turn that ended does not hold the next.
let sweep = 0;
async function recover(session: Brief, view: unknown) {
  const sent: { command: unknown; options: Record<string, unknown> }[] = [];
  const outcome = await dispatchBackgroundRecovery({
    brief: session,
    projectKey: "p1",
    project: { path: "/w", disabled: false },
    allBriefs: [session],
    inFlight: new Set(),
    sweepGeneration: (sweep += 1),
    modelSelectionView: view,
    handle: {
      send: async (_id: string, command: unknown, options: Record<string, unknown>) => {
        sent.push({ command, options });
      },
    } as never,
  });
  return { outcome, sent };
}

beforeEach(() => {
  useZaicodeUiPrefs.setState({
    autoRetry: true,
    autoRetryProjects: {},
    autoRetrySessions: {},
    resumeAfterCrash: true,
    resumeAfterCrashHours: 12,
  });
  useZaicodeAutoGoal.setState({ off: {} });
});

test("Auto Retry off holds the background host, for the app, the project and the chat", () => {
  const states: [string, Parameters<typeof useZaicodeUiPrefs.setState>[0]][] = [
    ["app", { autoRetry: false }],
    ["project", { autoRetryProjects: { p1: false } }],
    ["chat", { autoRetrySessions: { s1: false } }],
  ];
  assert.equal(classifyZaicodeProjectIdle("p1", [dropped()], false, true, false).state, "PRIMARY_READY_TO_CONTINUE");
  for (const [where, patch] of states) {
    useZaicodeUiPrefs.setState({ autoRetry: true, autoRetryProjects: {}, autoRetrySessions: {} });
    useZaicodeUiPrefs.setState(patch);
    assert.equal(zaicodeRecoveryHold(dropped()), "auto-retry-off", where);
    assert.equal(zaicodeRecoveryHold(brief({ crashCut: true })), "auto-retry-off", where);
    const idle = classifyZaicodeProjectIdle("p1", [dropped()], false, true, false);
    assert.notEqual(idle.state, "PRIMARY_READY_TO_CONTINUE", where);
    assert.equal(getZaicodeRecoveryStatus(dropped()).status, "DONE", `${where}: no recovery is promised`);
  }
});

test("a session a crash cut off obeys its switch and its age", () => {
  const now = Date.now();
  const cut = (hours: number, over: Partial<Brief> = {}) =>
    brief({ crashCut: true, updatedAt: now - hours * HOUR, ...over });
  assert.equal(zaicodeRecoveryHold(cut(1), now), null);
  assert.equal(zaicodeRecoveryHold(cut(13), now), "cut-too-old");
  assert.equal(
    classifyZaicodeProjectIdle("p1", [cut(13)], false, true, false).state,
    "DONE",
    "an old cut does not keep the project busy either",
  );
  const goal = { goalStatus: "active", goalObjective: "cc all" } as Partial<Brief>;
  assert.equal(zaicodeRecoveryHold(cut(13, goal), now), null, "an open goal answers to Auto Goal");
  useZaicodeAutoGoal.setState({ off: { p1: true } });
  assert.equal(zaicodeRecoveryHold(cut(13, goal), now), "cut-too-old", "unless Auto Goal is off");
  useZaicodeUiPrefs.setState({ resumeAfterCrash: false });
  assert.equal(zaicodeRecoveryHold(cut(1), now), "crash-resume-off");
  assert.equal(zaicodeRecoveryHold(dropped({ updatedAt: now }), now), null, "a failed turn is not a crash");
});

test("a held session does not hide the next one", () => {
  useZaicodeUiPrefs.setState({ autoRetrySessions: { s1: false } });
  const idle = classifyZaicodeProjectIdle("p1", [dropped(), dropped({ sessionId: "s2" })], false, true, false);
  assert.equal(idle.state, "PRIMARY_READY_TO_CONTINUE");
});

test("a refused request is repaired once, then it is another model's, then it says what it waits for", async () => {
  const first = refused(REASONING, { updatedAt: 1_000 });
  const repaired = await recover(first, only);
  assert.equal(repaired.outcome.action, "dispatched");
  assert.equal(repaired.sent.length, 1);
  assert.deepEqual(repaired.sent[0]!.options.modelSelection, {
    providerId: "stub",
    modelId: "one",
    options: { reasoningLevel: "off" },
  });

  const again = refused(REASONING, { updatedAt: 2_000 });
  const stuck = await recover(again, only);
  assert.deepEqual([stuck.outcome.action, stuck.sent.length], ["waiting", 0], "the same repair is not sent twice");
  assert.ok(isZaicodeNoRoute("s1", 2_000));
  const status = getZaicodeRecoveryStatus(again);
  assert.equal(status.status, "WAITING_ROUTE");
  assert.equal(status.why?.id, "zaicode.recovery.reason.noRoute");

  const moved = await recover(again, two);
  assert.equal(moved.outcome.action, "dispatched", "a model connected later is used by itself");
  assert.deepEqual(moved.sent[0]!.options.modelSelection, OTHER, "with a level, or the engine refuses the turn");
  assert.equal(moved.sent[0]!.options.keepSessionMode, true);
  assert.equal(isZaicodeNoRoute("s1", 2_000), false);
});

test("a defect nothing can correct in place goes to another model, not into silence", async () => {
  const tools = refused("Invalid schema for function 'apply_patch': tools[3].parameters", {
    sessionId: "s-tools",
    updatedAt: 3_000,
  });
  const moved = await recover(tools, two);
  assert.equal(moved.outcome.action, "dispatched");
  assert.deepEqual(moved.sent[0]!.options.modelSelection, OTHER);
  assert.equal((await recover(refused("Invalid schema for function 'x': tools[3].parameters", { sessionId: "s-tools2", updatedAt: 4_000 }), only)).outcome.action, "waiting");
  const unpriced = refused("Invalid schema for function 'x': tools[3].parameters", { sessionId: "s-tools3", updatedAt: 5_000 });
  assert.equal((await recover(unpriced, paid)).outcome.action, "waiting", "never onto a model of unknown price");
});

test("a repair sends only a level the model lists", async () => {
  const at = (sessionId: string, words = REASONING) => refused(words, { sessionId, updatedAt: 1 });
  const levelSent = async (values: string[], session: Brief) => {
    const { sent } = await recover(session, { providers: [model("stub", "one", values)] });
    return (sent[0]?.options.modelSelection as { options?: { reasoningLevel?: string } })?.options?.reasoningLevel;
  };
  assert.equal(await levelSent(["none", "high"], at("s-none")), "none");
  assert.equal(await levelSent(["enabled"], at("s-switch")), undefined, "nothing to correct, nothing is sent");
  const named = "Unsupported value: 'reasoning_effort' does not support 'xhigh'. Supported values are: 'low' and 'medium'.";
  assert.equal(await levelSent(["none", "low", "medium", "high", "xhigh"], at("s-named", named)), "medium");
  const moved = await recover(at("s-moved"), { providers: [model("stub", "one", ["enabled"]), free()] });
  assert.deepEqual(moved.sent[0]?.options.modelSelection, OTHER, "another model is asked at once");
  const blind = await recover(at("s-blind"), null);
  assert.deepEqual([blind.outcome.action, blind.sent.length], ["waiting", 0], "no catalog, no guess");
  assert.equal(isZaicodeNoRoute("s-blind", 1), false, "and no verdict about the models either");
  const unpriced = await recover(at("s-paid"), { providers: [model("stub", "one", ["enabled"]), model("other", "two")] });
  assert.deepEqual([unpriced.outcome.action, unpriced.sent.length], ["waiting", 0], "a model of unknown price is never taken by itself");
});

test("two models that refuse the same request do not hand it to each other for ever", async () => {
  const words = "Invalid schema for function 'x': tools[3].parameters";
  const on = (providerId: string, modelId: string, updatedAt: number) => {
    const base = refused(words, { sessionId: "s-ping", updatedAt });
    return { ...base, failure: { ...base.failure!, providerId, modelId } };
  };
  // Two accounts on the operator's direct free route: the only pair that may hand work over by itself.
  const pair = { providers: [model("stub", FREE, undefined, "https://api.tokenrouter.com/v1"), free()] };
  assert.equal((await recover(on("stub", FREE, 10), pair)).outcome.action, "dispatched");
  const back = await recover(on("other", FREE, 20), pair);
  assert.deepEqual([back.outcome.action, back.sent.length], ["waiting", 0]);
  forgetSettledZaicodeFailures([brief({ sessionId: "s-ping" })]);
  assert.equal((await recover(on("other", FREE, 30), pair)).outcome.action, "dispatched", "a clean end starts over");
});

test("a clean end clears what was counted against the session", () => {
  bumpZaicodeAutoRetryAttempt("s1");
  assert.ok(zaicodeInvalidRequestFailure("s1"), "the spent repair of the test above");
  forgetSettledZaicodeFailures([dropped(), brief({ crashCut: true })]);
  assert.ok(zaicodeAutoRetryAttempts("s1") > 0, "a failed or cut session keeps its count");
  forgetSettledZaicodeFailures([brief()]);
  assert.equal(zaicodeAutoRetryAttempts("s1"), 0);
  assert.equal(zaicodeInvalidRequestFailure("s1"), undefined);
});
