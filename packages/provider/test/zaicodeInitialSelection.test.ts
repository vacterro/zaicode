import assert from "node:assert/strict";
import test from "node:test";
import { resolveInitialModelSelection } from "../src/model-selection-config.js";
import type { ProviderRegistryView } from "../src/registry.js";

function model(modelId: string) {
  return {
    modelId,
    config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
  };
}

// Minimal registry with real ids: GLM account plan first (as in the real registry order), SAIRoute second.
const registry = {
  revision: 1,
  providers: [
    { providerId: "account:zai-individual-coding-plan", config: {}, models: [model("GLM-5.3")] },
    { providerId: "new-provider", config: {}, models: [model("SAIFREN")] },
  ],
} as unknown as ProviderRegistryView;

function withMode<T>(enabled: boolean, run: () => T): T {
  const previous = process.env.ZCODE_ZAICODE_MODE;
  process.env.ZCODE_ZAICODE_MODE = enabled ? "1" : "0";
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.ZCODE_ZAICODE_MODE;
    else process.env.ZCODE_ZAICODE_MODE = previous;
  }
}

test("ZAICODE: new drafts default to the operator provider, not GLM", () => {
  const result = withMode(true, () => resolveInitialModelSelection({ registry }));
  assert.equal(result.source, "registry-fallback");
  assert.equal(result.source !== "none" && result.selection.providerId, "new-provider");
});

test("ZAICODE: a configured GLM default yields to the operator provider", () => {
  const result = withMode(true, () =>
    resolveInitialModelSelection({
      registry,
      configuredDefault: {
        providerId: "account:zai-individual-coding-plan",
        modelId: "GLM-5.3",
        options: { reasoningLevel: "high" },
      },
    }),
  );
  assert.equal(result.source !== "none" && result.selection.providerId, "new-provider");
});

test("ZAICODE: GLM stays the fallback when it is the only provider", () => {
  const onlyGlm = { revision: 1, providers: [registry.providers[0]!] } as ProviderRegistryView;
  const result = withMode(true, () => resolveInitialModelSelection({ registry: onlyGlm }));
  assert.equal(
    result.source !== "none" && result.selection.providerId,
    "account:zai-individual-coding-plan",
  );
});

test("upstream mode keeps registry order", () => {
  const result = withMode(false, () => resolveInitialModelSelection({ registry }));
  assert.equal(
    result.source !== "none" && result.selection.providerId,
    "account:zai-individual-coding-plan",
  );
});

test("ZAICODE: a model nobody chose is a free one, wherever the list puts it", () => {
  const paidFirst = {
    revision: 1,
    providers: [
      { providerId: "gateway", config: {}, models: [model("gpt-6-astra"), model("vendor/flash-free")] },
    ],
  } as unknown as ProviderRegistryView;
  const pick = (zaicode: boolean, configuredDefault?: { providerId: string; modelId: string; options: { reasoningLevel: string } }) =>
    withMode(zaicode, () => {
      const result = resolveInitialModelSelection({ registry: paidFirst, configuredDefault });
      return result.source !== "none" ? result.selection.modelId : null;
    });
  assert.equal(pick(true), "vendor/flash-free");
  assert.equal(pick(false), "gpt-6-astra", "the upstream product keeps its own order");
  assert.equal(
    pick(true, { providerId: "gateway", modelId: "gpt-6-astra", options: { reasoningLevel: "high" } }),
    "gpt-6-astra",
    "the operator's own default is never replaced",
  );
});

test("ZAICODE: the operator's direct free route goes before a model that only sounds free", () => {
  const registry = {
    revision: 1,
    providers: [
      { providerId: "gateway", config: {}, models: [model("vendor/flash-free")] },
      {
        providerId: "rc",
        config: { api: { baseUrl: "https://api.runcomputer.id/v1" } },
        models: [model("deepseek-v4.1-flash-1214-free")],
      },
      {
        providerId: "run",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1/" } },
        models: [model("gpt-6-astra"), model("deepseek/deepseek-v4.1-flash-1214-free")],
      },
    ],
  } as unknown as ProviderRegistryView;
  const picked = withMode(true, () => resolveInitialModelSelection({ registry }));
  assert.equal(picked.source !== "none" && `${picked.selection.providerId}/${picked.selection.modelId}`, "run/deepseek/deepseek-v4.1-flash-1214-free");
});

test("ZAICODE: DeepSeek goes before GLM on the direct free route, whatever order the provider lists them", () => {
  const route = (models: string[]) => ({
    revision: 1,
    providers: [{ providerId: "run", config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: models.map(model) }],
  }) as unknown as ProviderRegistryView;
  const pick = (registry: ProviderRegistryView) => {
    const picked = withMode(true, () => resolveInitialModelSelection({ registry }));
    return picked.source !== "none" && picked.selection.modelId;
  };
  assert.equal(pick(route(["z-ai/glm-5.3-flash-free", "deepseek/deepseek-v4.1-flash-1214-free"])), "deepseek/deepseek-v4.1-flash-1214-free");
  assert.equal(pick(route(["gpt-6-astra", "z-ai/glm-5.3-flash", "z-ai/glm-5.3-flash-free"])), "z-ai/glm-5.3-flash-free");
});
