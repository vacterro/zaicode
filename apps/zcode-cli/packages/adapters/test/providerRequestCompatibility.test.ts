import assert from "node:assert/strict";
import test from "node:test";
import { compileModelOptionMaps } from "@zcode/model-option-map";
import {
  applyProviderRequestCompatibility,
  isMistralRequestBody,
} from "../src/model/provider-request-compatibility.js";
import { createModelOptionMapFetch } from "../src/model/model-option-map-fetch.js";

/**
 * T-589: the declarative option maps are the only producer of thinking /
 * reasoning fields today, but their wildcard overlay is config data. The final
 * JSON body is therefore filtered against the provider that actually receives
 * it, immediately before the physical send, so a future rule cannot leak GLM
 * fields into a Mistral request again.
 */

const GLM_MAP =
  '{\n  "thinking": {\n    "type": reasoningLevel == "disabled" || reasoningLevel == "none" ? "disabled" : "enabled"\n  },\n  "enable_thinking": reasoningLevel != "disabled" && reasoningLevel != "none",\n  "reasoning_effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel,\n  "reasoning": {\n    "effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel\n  }\n}';

const mistralFacts = {
  providerId: "custom-mistral",
  providerKind: "openai-compatible",
  baseURL: "https://api.mistral.ai/openai/v1",
  modelId: "mistral-small-latest",
};

function legacyBody(modelId = "mistral-small-latest"): Record<string, unknown> {
  const maps = compileModelOptionMaps({
    reasoningLevel: { map: GLM_MAP },
    maxOutputTokens: { map: "{'max_completion_tokens': maxOutputTokens}" },
  });
  return maps.apply(
    { model: modelId, messages: [{ role: "user", content: "Hello" }] },
    { reasoningLevel: "disabled", maxOutputTokens: 16 },
  );
}

test("the legacy wildcard body violates the Mistral schema", () => {
  const body = legacyBody();
  assert.equal((body.thinking as { type?: string } | undefined)?.type, "disabled");
  assert.equal(body.enable_thinking, false);
  assert.equal(body.reasoning_effort, "none");
  assert.equal((body.reasoning as { effort?: string } | undefined)?.effort, "none");
  assert.equal(body.max_completion_tokens, 16);
});

test("the Mistral guard removes undocumented fields and keeps max_tokens", () => {
  const result = applyProviderRequestCompatibility(legacyBody(), mistralFacts);
  assert.ok(!("thinking" in result.body));
  assert.ok(!("enable_thinking" in result.body));
  assert.ok(!("reasoning" in result.body));
  assert.ok(!("reasoning_effort" in result.body));
  assert.ok(!("max_completion_tokens" in result.body));
  assert.equal(result.body.max_tokens, 16);
  assert.deepEqual(
    [...result.removed].sort(),
    ["enable_thinking", "max_completion_tokens", "reasoning", "reasoning_effort", "thinking"],
  );
});

test("documented reasoning survives, an undocumented value does not", () => {
  const large = applyProviderRequestCompatibility(
    { model: "mistral-large-4-0", reasoning_effort: "medium", thinking: { type: "enabled" } },
    { ...mistralFacts, modelId: "mistral-large-4-0" },
  );
  assert.equal(large.body.reasoning_effort, "medium");
  assert.ok(!("thinking" in large.body));

  const invalid = applyProviderRequestCompatibility(
    { model: "mistral-large-4-0", reasoning_effort: "none" },
    { ...mistralFacts, modelId: "mistral-large-4-0" },
  );
  assert.ok(!("reasoning_effort" in invalid.body));
  assert.deepEqual(invalid.removed, ["reasoning_effort"]);

  const alias = applyProviderRequestCompatibility(
    { model: "mistral-small-latest", reasoning_effort: "high" },
    mistralFacts,
  );
  assert.ok(
    !("reasoning_effort" in alias.body),
    "an unknown -latest alias keeps the conservative default",
  );
});

test("non-Mistral providers and lookalike hosts are untouched", () => {
  for (const facts of [
    { providerId: "zai", providerKind: "openai-compatible", baseURL: "https://api.z.ai/api/coding/paas/v4", modelId: "glm-4.6" },
    { providerId: "generic", providerKind: "openai-compatible", baseURL: "https://example.com/v1", modelId: "mistral-small-latest" },
    { providerId: "lookalike", providerKind: "openai-compatible", baseURL: "https://api.mistral.ai.evil.example/v1", modelId: "mistral-small-latest" },
  ]) {
    const result = applyProviderRequestCompatibility(legacyBody(), facts);
    assert.equal((result.body.thinking as { type?: string } | undefined)?.type, "disabled");
    assert.equal(result.removed.length, 0);
  }
  assert.equal(
    isMistralRequestBody({ ...mistralFacts, baseURL: undefined }),
    false,
    "no base URL is not Mistral",
  );
});

test("the serialized body leaves the map fetch already cleaned for Mistral", async () => {
  const sent: unknown[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (input instanceof Request) sent.push(await input.clone().text());
    else sent.push(init?.body);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const maps = compileModelOptionMaps({
    reasoningLevel: { map: GLM_MAP },
    maxOutputTokens: { map: "{'max_completion_tokens': maxOutputTokens}" },
  });
  const capture: { body?: Record<string, unknown> } = {};
  const warnings: string[] = [];
  const wrapped = createModelOptionMapFetch({
    capture,
    fetch: fetchImpl,
    maps,
    values: { reasoningLevel: "disabled", maxOutputTokens: 16 },
    facts: mistralFacts,
    logger: { warn: (message) => warnings.push(message) },
  });
  await wrapped(new Request("https://api.mistral.ai/openai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "mistral-small-latest", messages: [] }),
  }));
  const serialized = JSON.parse(String(sent[0])) as Record<string, unknown>;
  assert.deepEqual(Object.keys(serialized).sort(), ["max_tokens", "messages", "model"]);
  assert.equal(serialized.max_tokens, 16);
  assert.deepEqual({ ...capture.body }, serialized);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /dropped parameters/);
});
