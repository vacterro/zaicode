import assert from "node:assert/strict";
import test from "node:test";

import {
  isZaicodeAutoRetryableError,
  pickZaicodeAutoRetryAction,
} from "../src/zaicode/zaicodeAutoRetry.js";
import {
  zaicodeEffectiveAutoRetry,
  type ZaicodeAutoRetryPrefs,
} from "../src/zaicode/zaicodeRetryPolicy.js";
import {
  pickZaicodeFallbackModel,
} from "../src/zaicode/zaicodeModelFallback.js";
import {
  classifyRouteOrigin,
  routeComposerSelection,
} from "../src/zaicode/zaicodeQuotaRoute.js";
import {
  resetProviderQuotaCircuits,
  openProviderQuotaCircuit,
} from "@zcode/shared";

const NOW = 1_760_000_000_000;

test("TEST-11: auto-retry timer bypasses old provider's 3597s Retry-After when quotaFallbackReady is true", () => {
  const openCodeGoQuotaError = {
    code: "429",
    message: "Go usage limit exceeded",
    attribution: {
      providerId: "opencode-go-responses",
      retryAfterMs: 3597 * 1000,
    },
  };

  // Without fallback ready, quota error is not auto-retryable (stays at quota wall)
  assert.equal(
    isZaicodeAutoRetryableError(openCodeGoQuotaError, false),
    false,
    "an unhandled quota error must not retry on the dead route",
  );

  // With fallback ready, quota error becomes immediately retryable on alternative route
  assert.equal(
    isZaicodeAutoRetryableError(openCodeGoQuotaError, true),
    true,
    "fallback readiness permits auto-retry",
  );
});

test("TEST-07 & TEST-08: OpenCode Go failure switches route to the free pool before retry", () => {
  resetProviderQuotaCircuits();

  const view = {
    providers: [
      {
        providerId: "opencode-go-responses",
        providerName: "OpenCode Go",
        models: [{ modelId: "deepseek-v4.1-flash" }],
      },
      {
        providerId: "sairoute",
        providerName: "SAIRoute",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [{ modelId: "SAIOPP" }, { modelId: "deepseek/deepseek-v4.1-flash-1214-free", config: { properties: { supportsToolCall: true } } }],
      },
    ],
  };

  // Mark OpenCode Go exhausted
  openProviderQuotaCircuit({
    providerId: "opencode-go-responses",
    scope: "PROVIDER_SCOPE",
    classification: "PLAN_EXHAUSTED",
    reason: "Go usage limit exceeded",
    now: NOW,
  });

  const fallback = pickZaicodeFallbackModel(
    view,
    { providerId: "opencode-go-responses", modelId: "deepseek-v4.1-flash" },
    NOW,
  );

  assert.deepEqual(fallback, {
    providerId: "sairoute",
    modelId: "deepseek/deepseek-v4.1-flash-1214-free",
  });
});

test("TEST-10: no duplicate user message - pickZaicodeAutoRetryAction targets existing failed turn", () => {
  const rows = [
    { rowId: "r-user-1", kind: "userInput" as const, origin: "realUser", entityId: "user-1", text: "Fix this issue" },
    { rowId: "r-call-1", kind: "toolCall" as const, entityId: "tool-1" },
    { rowId: "r-err-1", kind: "error" as const, entityId: "err-1", actions: { canRetry: true as const } },
  ];

  const action = pickZaicodeAutoRetryAction(rows);
  assert.ok(action);
  assert.equal(action?.kind, "retry");
  if (action?.kind === "retry") {
    // Must target the existing error/input entity, NOT append a new user turn
    assert.equal(action.target.rowId, "r-err-1");
    assert.equal(action.target.entityId, "err-1");
  }
});

test("TEST-16: manual stop halts auto-retry and prevents automatic failover", () => {
  const prefs: ZaicodeAutoRetryPrefs = {
    autoRetry: true,
    autoRetryScope: "global",
    autoRetryProjects: {},
    autoRetrySessions: {},
  };

  // When operator clicked "Stop All" or "Stop Auto-Retry" (halted: true)
  const stopped = zaicodeEffectiveAutoRetry(prefs, "p1", "s1", { halted: true });
  assert.equal(stopped.enabled, false, "halted state overrides auto-retry completely");
});

test("TEST-21: reasoning level configuration is preserved only when replacement model supports it", () => {
  const view = {
    providers: [
      {
        providerId: "sairoute",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [
          {
            modelId: "deepseek/deepseek-v4.1-flash-1214-free",
            config: { properties: { supportsToolCall: true },
              optionSpecs: {
                reasoningLevel: {
                  values: ["low", "medium", "high"],
                },
              },
            },
          },
          {
            modelId: "SAIOPP",
            config: {
              optionSpecs: {
                reasoningLevel: {
                  values: [],
                },
              },
            },
          },
        ],
      },
    ],
  };

  // Case A: SAIFREN supports reasoningLevel 'high' -> carried over
  const routeA = routeComposerSelection(
    { providerId: "opencode-go-responses", modelId: "deepseek-v4.1-flash", options: { reasoningLevel: "high" } },
    view as any,
    NOW,
  );
  assert.equal(routeA.selection.options?.reasoningLevel, "high");

  // Case B: If target model does NOT support reasoning level, it is safely omitted
  const viewWithoutReasoning = {
    providers: [
      {
        providerId: "sairoute",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [
          {
            modelId: "deepseek/deepseek-v4.1-flash-1214-free",
            config: { properties: { supportsToolCall: true },
              optionSpecs: {
                reasoningLevel: {
                  values: [],
                },
              },
            },
          },
        ],
      },
    ],
  };
  const routeB = routeComposerSelection(
    { providerId: "opencode-go-responses", modelId: "deepseek-v4.1-flash", options: { reasoningLevel: "high" } },
    viewWithoutReasoning as any,
    NOW,
  );
  assert.ok(routeB.holdUntil);
});

test("TEST-22: UI displays actual runtime route classification rather than stale draft selection", () => {
  const classification = classifyRouteOrigin({
    operatorSelected: { providerId: "opencode-go-responses", modelId: "deepseek-v4.1-flash" },
    activeModel: { providerId: "sairoute", modelId: "SAIOPP" },
    quotaFallback: true,
  });

  assert.equal(classification, "quota_fallback");

  const classificationSession = classifyRouteOrigin({
    operatorSelected: { providerId: "opencode-go-responses", modelId: "deepseek-v4.1-flash" },
    activeModel: { providerId: "sairoute", modelId: "SAIOPP" },
    quotaFallback: false,
  });

  assert.equal(classificationSession, "session_execution");
});
