import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyProviderFailure,
  isProviderQuotaExhaustionClass,
  openProviderQuotaCircuit,
  providerQuotaCircuit,
  resetProviderQuotaCircuits,
  pickZaicodeFallbackRoute,
} from "@zcode/shared";
import type { ConversationTelemetryFact } from "@zcode/shared/zcode-protocol-v4";
import {
  isProvenQuotaExhaustion,
  noteProviderQuotaCircuitFromFact,
} from "../src/host/hostProviderQuotaCircuit.js";

const NOW = 1_760_000_000_000;

test("TEST-01: exact OpenCode Go 429 fixture with retryable=true and 'Go usage limit exceeded' is classified as plan exhaustion", () => {
  const input = {
    providerId: "opencode-go-responses",
    modelId: "deepseek-v4.1-flash",
    statusCode: 429,
    reason: "rate_limited",
    retryable: true,
    message: "Go usage limit exceeded",
    requestId: "5641a934-b8dd-406e-849e-ff1b06b985a1",
  };

  const classification = classifyProviderFailure(input);
  assert.equal(classification, "PLAN_EXHAUSTED");
  assert.equal(isProviderQuotaExhaustionClass(classification), true);

  const fact: ConversationTelemetryFact = {
    kind: "model.request.status",
    status: "model_request_failed",
    requestId: input.requestId,
    providerId: input.providerId,
    modelId: input.modelId,
    transport: "http",
    attempt: 1,
    maxAttempts: 50,
    statusCode: 429,
    reason: "rate_limited",
    retryable: true,
    message: "Go usage limit exceeded",
    retryAfterMs: 3597000,
  } as unknown as ConversationTelemetryFact;

  assert.equal(isProvenQuotaExhaustion(fact), true, "must recognize plan exhaustion even when retryable=true");
});

test("TEST-02: transient 429 without plan-exhaustion evidence is not falsely classified as permanent quota exhaustion", () => {
  const transientInput = {
    providerId: "opencode-go-responses",
    modelId: "deepseek-v4.1-flash",
    statusCode: 429,
    reason: "rate_limited",
    retryable: true,
    message: "Too many requests, please slow down (burst limit)",
    retryAfterMs: 2000,
  };

  const classification = classifyProviderFailure(transientInput);
  assert.equal(classification, "TEMPORARY_RATE_LIMIT");
  assert.equal(isProviderQuotaExhaustionClass(classification), false);

  const transientFact: ConversationTelemetryFact = {
    kind: "model.request.status",
    status: "model_request_failed",
    requestId: "req-transient",
    providerId: "opencode-go-responses",
    modelId: "deepseek-v4.1-flash",
    transport: "http",
    attempt: 1,
    maxAttempts: 3,
    statusCode: 429,
    reason: "rate_limited",
    retryable: true,
    message: "Too many requests, please slow down (burst limit)",
  } as unknown as ConversationTelemetryFact;

  assert.equal(isProvenQuotaExhaustion(transientFact), false);
});

test("TEST-03: OpenCode Go exhausted -> automatic switch to SAIFREN, never to the paid SAIOPP", () => {
  resetProviderQuotaCircuits();

  const openCodeGoFact: ConversationTelemetryFact = {
    kind: "model.request.status",
    status: "model_request_failed",
    requestId: "req-opencode",
    providerId: "opencode-go-responses",
    modelId: "deepseek-v4.1-flash",
    transport: "http",
    attempt: 1,
    maxAttempts: 50,
    statusCode: 429,
    reason: "rate_limited",
    retryable: true,
    message: "Go usage limit exceeded",
    retryAfterMs: 3597000,
  } as unknown as ConversationTelemetryFact;

  assert.equal(noteProviderQuotaCircuitFromFact(openCodeGoFact, NOW), true);
  assert.ok(providerQuotaCircuit("opencode-go-responses", NOW), "OpenCode Go must be held in circuit");

  const providers = [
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
  ];

  const fallback = pickZaicodeFallbackRoute({ providers }, {
    exclude: { providerId: "opencode-go-responses", modelId: "deepseek-v4.1-flash" },
    now: NOW,
  });

  assert.deepEqual(fallback, {
    providerId: "sairoute",
    modelId: "deepseek/deepseek-v4.1-flash-1214-free",
  });
});

test("TEST-04: OpenCode Go exhausted, SAIOPP exhausted, SAIFREN available -> automatic switch to SAIFREN", () => {
  resetProviderQuotaCircuits();

  // 1. OpenCode Go exhausted
  openProviderQuotaCircuit({
    providerId: "opencode-go-responses",
    scope: "PROVIDER_SCOPE",
    classification: "PLAN_EXHAUSTED",
    reason: "Go usage limit exceeded",
    now: NOW,
  });

  // 2. SAIOPP combo exhausted
  openProviderQuotaCircuit({
    providerId: "sairoute",
    modelId: "SAIOPP",
    scope: "MODEL_SCOPE",
    classification: "MODEL_QUOTA_EXHAUSTED",
    reason: "model quota exhausted",
    now: NOW,
  });

  assert.ok(providerQuotaCircuit("opencode-go-responses", NOW));
  assert.ok(providerQuotaCircuit("sairoute", "SAIOPP", NOW));
  assert.equal(providerQuotaCircuit("sairoute", "deepseek/deepseek-v4.1-flash-1214-free", NOW), null, "SAIFREN must remain available");

  const providers = [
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
  ];

  const fallback = pickZaicodeFallbackRoute({ providers }, {
    exclude: { providerId: "sairoute", modelId: "SAIOPP" },
    now: NOW,
  });

  assert.deepEqual(fallback, {
    providerId: "sairoute",
    modelId: "deepseek/deepseek-v4.1-flash-1214-free",
  });
});

test("TEST-05: SAIOPP and SAIFREN share one SAIRoute providerId: exhaustion of one combo does not disable the other", () => {
  resetProviderQuotaCircuits();

  openProviderQuotaCircuit({
    providerId: "sairoute",
    modelId: "SAIOPP",
    scope: "MODEL_SCOPE",
    classification: "MODEL_QUOTA_EXHAUSTED",
    reason: "upstream quota exceeded",
    now: NOW,
  });

  // SAIOPP circuit is open
  assert.ok(providerQuotaCircuit("sairoute", "SAIOPP", NOW));

  // SAIFREN circuit is closed (available)
  assert.equal(providerQuotaCircuit("sairoute", "deepseek/deepseek-v4.1-flash-1214-free", NOW), null);

  // Router-level query returns null (the router is still alive for other models)
  assert.equal(providerQuotaCircuit("sairoute", NOW), null);
});

test("TEST-06: router-wide outage correctly blocks both affected combos", () => {
  resetProviderQuotaCircuits();

  openProviderQuotaCircuit({
    providerId: "sairoute",
    scope: "PROVIDER_SCOPE",
    classification: "PROVIDER_UNAVAILABLE",
    reason: "503 service unavailable",
    now: NOW,
  });

  // Both combos are held due to provider-wide outage
  assert.ok(providerQuotaCircuit("sairoute", "SAIOPP", NOW));
  assert.ok(providerQuotaCircuit("sairoute", "deepseek/deepseek-v4.1-flash-1214-free", NOW));
  assert.ok(providerQuotaCircuit("sairoute", NOW));
});
