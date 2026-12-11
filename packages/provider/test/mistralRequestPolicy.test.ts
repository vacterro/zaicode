import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileModelOptionMaps } from "@zcode/model-option-map";
import { parseZCodeBuiltinModelConfigRules } from "../src/config/schema.js";

/**
 * T-589: the built-in model-API wildcard for `openai-chat-completions` injects
 * Z.ai/GLM thinking fields. A Mistral OpenAI-compatible endpoint rejects them
 * with `thinking: Extra inputs are not permitted`. The provider-site rules must
 * win for the Mistral host, without changing GLM, generic compatible providers
 * or routing by model-id prefix.
 */

const json = JSON.parse(
  readFileSync(new URL("../../../config/provider/zcode-builtin.json", import.meta.url), "utf8"),
) as { config: { modelConfigRules: unknown } };
const rules = parseZCodeBuiltinModelConfigRules(json.config.modelConfigRules);

function resolvedBody(
  input: { baseUrl: string; apiType: string; modelId: string },
  reasoningLevel: string,
): Record<string, unknown> {
  const config = rules.resolve({ providerId: "custom", ...input });
  const reasoning = config.optionSpecs.reasoningLevel;
  const max = config.optionSpecs.maxOutputTokens;
  assert.ok(reasoning?.map, "reasoning map resolves");
  assert.ok(max?.map, "max output map resolves");
  const maps = compileModelOptionMaps({
    reasoningLevel: { map: reasoning.map },
    maxOutputTokens: { map: max.map },
  });
  return maps.apply(
    { model: input.modelId, messages: [{ role: "user", content: "Hello" }] },
    { reasoningLevel, maxOutputTokens: 16 },
  );
}

const MISTRAL = {
  baseUrl: "https://api.mistral.ai/openai/v1",
  apiType: "openai-chat-completions",
  modelId: "mistral-small-latest",
};
const REJECTED_MISTRAL_FIELDS = [
  "thinking",
  "enable_thinking",
  "reasoning",
  "reasoning_effort",
  "max_completion_tokens",
];

test("the pre-fix wildcard map is the reason Mistral rejected the request", () => {
  // Reproduces the shipped wildcard rule directly, independent of the site rules.
  const config = rules.resolve({
    providerId: "custom",
    baseUrl: "https://api.mistral.ai/openai/v1",
    apiType: "openai-chat-completions",
    modelId: "mistral-small-latest",
  });
  const wildcard = rules
    .rules()
    .find(
      (rule) =>
        rule.type === "model-api" &&
        rule.modelMatch === ".*" &&
        rule.apiTypeMatch === "openai-chat-completions",
    );
  assert.ok(wildcard, "the wildcard openai-chat rule still exists for other providers");
  const map = wildcard.config.toJSON().optionSpecs?.reasoningLevel?.map;
  assert.equal(typeof map, "string");
  const old = compileModelOptionMaps({
    reasoningLevel: { map: map as string },
    maxOutputTokens: { map: "{'max_completion_tokens': maxOutputTokens}" },
  }).apply(
    { model: "mistral-small-latest", messages: [] },
    { reasoningLevel: "disabled", maxOutputTokens: 16 },
  );
  assert.equal((old.thinking as { type?: string } | undefined)?.type, "disabled");
  assert.equal(old.enable_thinking, false);
  assert.equal(old.reasoning_effort, "none");
  assert.equal((old.reasoning as { effort?: string } | undefined)?.effort, "none");
  assert.equal(old.max_completion_tokens, 16);
  // The site rule now overrides that same model/transport.
  assert.notEqual(config.optionSpecs.reasoningLevel?.map, map);
});

test("a Mistral custom endpoint gets no undocumented reasoning or max-token fields", () => {
  for (const level of ["disabled", "enabled"]) {
    const body = resolvedBody(MISTRAL, level);
    for (const field of REJECTED_MISTRAL_FIELDS) {
      assert.ok(!(field in body), `${field} must be absent (${level})`);
    }
    assert.equal(body.max_tokens, 16);
    assert.equal(body.model, "mistral-small-latest");
  }
});

test("Mistral's site policy matches URL variants and ignores lookalike hosts", () => {
  for (const baseUrl of [
    "https://api.mistral.ai",
    "https://api.mistral.ai/",
    "https://api.mistral.ai/openai/v1",
    "https://api.mistral.ai/openai/v1/",
    "https://API.MISTRAL.AI/openai/v1",
  ]) {
    const body = resolvedBody({ ...MISTRAL, baseUrl }, "disabled");
    assert.ok(!("thinking" in body), `${baseUrl} is treated as Mistral`);
    assert.equal(body.max_tokens, 16);
  }
  const lookalike = resolvedBody(
    { ...MISTRAL, baseUrl: "https://api.mistral.ai.evil.example/v1" },
    "disabled",
  );
  assert.equal(
    (lookalike.thinking as { type?: string } | undefined)?.type,
    "disabled",
    "a lookalike host is not Mistral",
  );
});

test("documented Mistral models keep model-specific reasoning", () => {
  const small = resolvedBody(
    { ...MISTRAL, modelId: "mistral-small-2603" },
    "enabled",
  );
  assert.equal(small.reasoning_effort, "high");
  assert.ok(!("thinking" in small));

  const large = resolvedBody({ ...MISTRAL, modelId: "mistral-large-4-0" }, "medium");
  assert.equal(large.reasoning_effort, "medium");
  assert.ok(!("thinking" in large));

  const glm = resolvedBody({ ...MISTRAL, modelId: "zai-glm-5-3" }, "max");
  assert.equal(glm.reasoning_effort, "max");

  const disabledLarge = resolvedBody({ ...MISTRAL, modelId: "mistral-large-4-0" }, "disabled");
  assert.ok(!("reasoning_effort" in disabledLarge));
});

test("GLM and generic OpenAI-compatible providers keep their previous payload", () => {
  const glm = resolvedBody(
    { baseUrl: "https://api.z.ai/api/coding/paas/v4", apiType: "openai-chat-completions", modelId: "glm-4.6" },
    "disabled",
  );
  assert.equal((glm.thinking as { type?: string } | undefined)?.type, "disabled");
  assert.equal(glm.enable_thinking, false);
  assert.equal(glm.max_completion_tokens, 16);

  const generic = resolvedBody(
    { baseUrl: "https://example.com/v1", apiType: "openai-chat-completions", modelId: "mistral-small-latest" },
    "enabled",
  );
  assert.equal((generic.thinking as { type?: string } | undefined)?.type, "enabled");
  assert.equal(generic.reasoning_effort, "high");
  assert.equal(
    generic.max_completion_tokens,
    16,
    "a Mistral model behind an unknown gateway is not routed by model id",
  );
});
