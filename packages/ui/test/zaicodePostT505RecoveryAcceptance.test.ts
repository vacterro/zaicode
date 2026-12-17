import assert from "node:assert/strict";
import test from "node:test";
import {
  pickZaicodeFallbackModel,
  type FallbackView,
} from "../src/zaicode/zaicodeModelFallback.js";
import { checkModelRouteCapabilities, pickZaicodeFallbackRoute } from "@zcode/shared";
import {
  computeZaicodeRepairedPayload,
  dispatchZaicodeReplayRecovery,
  planZaicodeReplayRecovery,
  type ZaicodeSessionBrief,
  type ZaicodeSessionFailureBrief,
} from "../src/zaicode/zaicodeReplayRecovery.js";
import {
  dispatchBackgroundRecovery,
} from "../src/zaicode/zaicodeBackgroundSupervisor.js";
import {
  clearZaicodeRetrySafety,
  recordZaicodeInvalidRequestFailure,
} from "../src/zaicode/zaicodeRetrySafety.js";

function makeBrief(overrides: Partial<ZaicodeSessionBrief> = {}): ZaicodeSessionBrief {
  return {
    sessionId: "s1",
    projectKey: "p1",
    title: "test session",
    workspacePath: "/workspace",
    running: false,
    waiting: false,
    failed: false,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1000,
    model: "sairoute/SAIFREN",
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    queue: null,
    failure: undefined,
    ...overrides,
  };
}

function makeFailure(overrides: Partial<ZaicodeSessionFailureBrief> = {}): ZaicodeSessionFailureBrief {
  return {
    code: "invalid_request",
    reason: "invalid_request",
    providerErrorCode: "invalid_request",
    providerId: "new-provider",
    modelId: "SAIFREN",
    at: 1000,
    commitProvenance: "NO_OUTPUT",
    streamOutputCommitted: false,
    durableRecoveryAnchorId: "",
    awaitingToolResultReconciliation: false,
    ...overrides,
  };
}

test("Finding C: model-only route exclusion never reselects the failed route", () => {
  const view: FallbackView = {
    providers: [
      {
        providerId: "sairoute",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [
          { modelId: "SAIFREN", config: { properties: { supportsToolCall: true } } },
          { modelId: "deepseek/deepseek-v4.1-flash-1214-free", config: { properties: { supportsToolCall: true } } },
        ],
      },
    ],
  };

  // 1. Bare model string "SAIFREN" (no slash) must exclude sairoute/SAIFREN and pick the next free model
  const fallback = pickZaicodeFallbackModel(view, "SAIFREN", 1000);
  assert.ok(fallback !== null);
  assert.equal(fallback.modelId, "deepseek/deepseek-v4.1-flash-1214-free", "Must not reselect excluded SAIFREN model");
  assert.equal(fallback.providerId, "sairoute");

  // 2. Object with only modelId must also exclude SAIFREN
  const fallbackObj = pickZaicodeFallbackModel(view, { modelId: "SAIFREN" }, 1000);
  assert.ok(fallbackObj !== null);
  assert.equal(fallbackObj.modelId, "deepseek/deepseek-v4.1-flash-1214-free");

  // 3. the shared picker directly; a model id with a slash of its own is not a provider/model pair
  const poolFallback = pickZaicodeFallbackRoute(view, { exclude: { modelId: "SAIFREN" }, now: 1000 });
  assert.ok(poolFallback !== null);
  assert.equal(poolFallback.modelId, "deepseek/deepseek-v4.1-flash-1214-free");
  assert.equal(pickZaicodeFallbackModel(view, "deepseek/deepseek-v4.1-flash-1214-free", 1000), null);
});

test("Finding B: capability-incompatible fallback is rejected, compatible accepted", () => {
  const view: FallbackView = {
    providers: [
      {
        providerId: "sairoute",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [
          {
            modelId: "TEXT_ONLY_MODEL-free",
            config: {
              properties: {
                supportsToolCall: false,
                contextWindow: 128000,
              },
            },
          },
          {
            modelId: "deepseek/deepseek-v4.1-flash-1214-free",
            config: {
              properties: {
                supportsToolCall: true,
                contextWindow: 128000,
              },
            },
          },
        ],
      },
    ],
  };

  // 1. Candidate compatibility check
  assert.equal(
    checkModelRouteCapabilities(view.providers[0]!.models[0]!, { requiresToolCall: true }),
    false,
    "Text-only model must not satisfy requiresToolCall",
  );
  assert.equal(
    checkModelRouteCapabilities(view.providers[0]!.models[1]!, { requiresToolCall: true }),
    true,
    "Tool capable model must satisfy requiresToolCall",
  );

  // 2. pickZaicodeFallbackModel with capability requirements skips incompatible model
  const picked = pickZaicodeFallbackModel(
    view,
    undefined,
    1000,
    { requiresToolCall: true },
  );
  assert.ok(picked !== null);
  assert.equal(picked.modelId, "deepseek/deepseek-v4.1-flash-1214-free", "Must skip incompatible model and pick tool-capable model");

  // 3. If no models meet requirements across all providers, returns null
  const viewOnlyIncompatible: FallbackView = {
    providers: [
      {
        providerId: "sairoute",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [
          {
            modelId: "TEXT_ONLY_MODEL-free",
            config: {
              properties: {
                supportsToolCall: false,
                contextWindow: 128000,
              },
            },
          },
        ],
      },
    ],
  };
  const none = pickZaicodeFallbackModel(
    viewOnlyIncompatible,
    undefined,
    1000,
    { requiresToolCall: true },
  );
  assert.equal(none, null, "Must return null when all candidate routes are capability-incompatible");
});

test("Finding D: original generic invalid_request screenshot shape allows precommit failover once, then blocks", () => {
  clearZaicodeRetrySafety();
  const brief = makeBrief({
    failed: true,
    failure: makeFailure({
      providerId: "new-provider",
      modelId: "SAIFREN",
      code: "invalid_request",
      reason: "invalid_request",
      providerErrorCode: "invalid_request",
      retryable: false,
      commitProvenance: "NO_OUTPUT",
    }),
  });

  // Attempt 0: First occurrence of generic invalid_request precommit failover
  const plan1 = planZaicodeReplayRecovery(brief);
  assert.ok(plan1 !== undefined);
  assert.equal(plan1.action, "switch-route", "Precommit generic invalid_request must be eligible for route switch");
  assert.equal(plan1.decision, "SWITCH_COMPATIBLE_ROUTE");

  // Simulate attempt consumed by recording failure fingerprint
  if ("fingerprint" in plan1 && plan1.fingerprint) {
    recordZaicodeInvalidRequestFailure({
      sessionId: brief.sessionId,
      fingerprint: plan1.fingerprint,
      rootCause: "UNKNOWN_INVALID_REQUEST",
      decision: "SWITCH_COMPATIBLE_ROUTE",
      lastOutcome: "accepted",
      maxAttempts: 1,
    });
  }

  // Attempt 1: Re-evaluating after 1 attempt blocks instead of looping
  const plan2 = planZaicodeReplayRecovery(brief);
  assert.ok(plan2 !== undefined);
  assert.equal(plan2.action, "block", "After attempt budget exhausted, must block to prevent retry storms");
  assert.equal(plan2.decision, "BLOCK_UNKNOWN");
});

test("Finding A: unsupported reasoning option is materially corrected in outbound payload", async () => {
  clearZaicodeRetrySafety();
  const brief = makeBrief({
    failed: true,
    model: "new-provider/SAIFREN",
    failure: makeFailure({
      code: "invalid_request",
      reason: "invalid_request",
      providerErrorMessage: "unsupported parameter: reasoning_effort is not supported by this model",
      providerFailureClass: "UNSUPPORTED_REASONING_MODE",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const plan = planZaicodeReplayRecovery(brief);
  assert.ok(plan !== undefined);
  assert.equal(plan.action, "repair");

  // Verify computeZaicodeRepairedPayload produces corrected payload
  const view: FallbackView = {
    providers: [
      {
        providerId: "new-provider",
        models: [{ modelId: "SAIFREN", config: { optionSpecs: { reasoningLevel: { values: ["off", "high"] } } } }],
      },
    ],
  };
  const repaired = computeZaicodeRepairedPayload(brief, plan as any, view);
  assert.equal(repaired.mutated, true);
  assert.deepEqual(repaired.modelSelection, {
    providerId: "new-provider",
    modelId: "SAIFREN",
    options: { reasoningLevel: "off" },
  });

  // Verify dispatchZaicodeReplayRecovery sends corrected modelSelection
  let capturedOptions: any = null;
  const handle = {
    send: async (_sid: string, _cmd: any, options: any) => {
      capturedOptions = options;
    },
  };

  const outcome = await dispatchZaicodeReplayRecovery({
    brief,
    command: { kind: "text", text: "cc" },
    handle,
    modelSelectionView: view,
  });

  assert.equal(outcome.status, "dispatched");
  assert.equal(outcome.action, "repair");
  assert.ok(capturedOptions !== null);
  assert.deepEqual(capturedOptions.modelSelection, {
    providerId: "new-provider",
    modelId: "SAIFREN",
    options: { reasoningLevel: "off" },
  });
});

test("Finding E: SAIPEN authority and stop gates strictly protect all fallback and repair branches", async () => {
  clearZaicodeRetrySafety();
  const view: FallbackView = {
    providers: [
      {
        providerId: "sairoute",
        models: [{ modelId: "SAIOPP", config: { properties: { supportsToolCall: true } } }],
      },
    ],
  };

  const brief = makeBrief({
    failed: true,
    failure: makeFailure({
      commitProvenance: "NO_OUTPUT",
    }),
  });

  let sent = false;
  const handle = {
    send: async () => {
      sent = true;
    },
  };

  // 1. Manually stopped session must block with BLOCK_OPERATOR_STOP
  const stoppedBrief = makeBrief({
    ...brief,
    manuallyStopped: true,
  });
  const stoppedOutcome = await dispatchBackgroundRecovery({
    brief: stoppedBrief,
    projectKey: "proj-1",
    project: { path: "/workspace", hasSaipen: false, disabled: false },
    allBriefs: [stoppedBrief],
    inFlight: new Set(),
    handle,
    modelSelectionView: view,
  });
  assert.equal(stoppedOutcome.action, "blocked");
  assert.equal(stoppedOutcome.decision, "BLOCK_OPERATOR_STOP");
  assert.equal(sent, false);

  // 2. SAIPEN project without goal objective must hold for operator authorization
  const saipenOutcome = await dispatchBackgroundRecovery({
    brief,
    projectKey: "proj-1",
    project: { path: "/workspace", hasSaipen: true, disabled: false },
    allBriefs: [brief],
    inFlight: new Set(),
    handle,
    modelSelectionView: view,
  });
  assert.equal(saipenOutcome.action, "held");
  assert.equal(saipenOutcome.decision, "BLOCK_AUTHORIZATION");
  assert.equal(sent, false);
});

test("Requirement 3: invalid tool schema does not drop required tools", () => {
  const brief = makeBrief({
    failed: true,
    model: "new-provider/SAIFREN",
    failure: makeFailure({
      code: "invalid_request",
      reason: "invalid_request",
      providerErrorMessage: "Tool customTool schema error: $defs are not supported",
      providerFailureClass: "INVALID_TOOL_SCHEMA",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const plan = planZaicodeReplayRecovery(brief);
  assert.ok(plan !== undefined);
  assert.equal(plan.action, "repair");

  const repaired = computeZaicodeRepairedPayload(brief, plan as any, null);
  // Must NOT blindly strip required tools from the request
  assert.equal(repaired.mutated, false, "Must not drop required tools; should signal route switch required");
});

test("Requirement 8: postcommit and unknown side effects are never replayed", () => {
  // 1. Tool result committed without anchor -> blocks whole-turn replay
  const committedBrief = makeBrief({
    failed: true,
    failure: makeFailure({
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "",
      awaitingToolResultReconciliation: false,
    }),
  });
  const committedPlan = planZaicodeReplayRecovery(committedBrief);
  assert.ok(committedPlan !== undefined);
  assert.equal(committedPlan.action, "block");
  assert.equal(committedPlan.decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");

  // 2. Unknown side effects -> blocks unknown outcome
  const unknownBrief = makeBrief({
    failed: true,
    failure: makeFailure({
      commitProvenance: "UNKNOWN_SIDE_EFFECT",
      streamOutputCommitted: true,
    }),
  });
  const unknownPlan = planZaicodeReplayRecovery(unknownBrief);
  assert.ok(unknownPlan !== undefined);
  assert.equal(unknownPlan.action, "block");
  assert.equal(unknownPlan.decision, "BLOCK_UNKNOWN_OUTCOME");
});

test("Requirement 10: duplicate sends across multiple owners are strictly prevented by durable lease", async () => {
  clearZaicodeRetrySafety();
  const brief = makeBrief({
    failed: true,
    updatedAt: 2000,
    failure: makeFailure({
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "anchor-999",
      awaitingToolResultReconciliation: false,
    }),
  });

  let sendCount = 0;
  const handle = {
    send: async () => {
      sendCount += 1;
    },
  };

  // Owner 1 dispatches
  const outcome1 = await dispatchZaicodeReplayRecovery({
    brief,
    command: { kind: "text", text: "cc" },
    handle,
  });
  assert.equal(outcome1.status, "dispatched");
  assert.equal(sendCount, 1);

  // Owner 2 attempts duplicate send for same episode while lease is active
  const outcome2 = await dispatchZaicodeReplayRecovery({
    brief,
    command: { kind: "text", text: "cc" },
    handle,
  });
  assert.equal(outcome2.status, "already-claimed", "Second sender must be rejected by lease");
  assert.equal(sendCount, 1, "Send count must remain exactly 1");
});

test("Requirement 11: failed recovery has an observable state and actionable reason", async () => {
  clearZaicodeRetrySafety();
  const brief = makeBrief({
    failed: true,
    failure: makeFailure({
      code: "invalid_request",
      reason: "invalid_request",
      providerErrorMessage: "Tool schema invalid",
      providerFailureClass: "INVALID_TOOL_SCHEMA",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const handle = {
    send: async () => {},
  };

  const outcome = await dispatchZaicodeReplayRecovery({
    brief,
    command: { kind: "text", text: "cc" },
    handle,
  });

  assert.equal(outcome.status, "refused");
  assert.equal(outcome.action, "repair");
  assert.ok("reason" in outcome && outcome.reason.length > 0, "Refusal must provide observable actionable reason");
});
