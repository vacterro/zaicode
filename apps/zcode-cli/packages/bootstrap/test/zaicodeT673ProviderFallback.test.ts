import assert from "node:assert/strict";
import { test } from "node:test";
import type { Model, ModelSelection } from "@zcode/contracts";
import {
  ApiProviderModelRuntime,
  type ProviderRegistryModelSource,
} from "../src/app/provider-registry-model-runtime.js";

/**
 * T-673: one provider id that the registry no longer owns (renamed, removed,
 * or restored from an older profile) used to fail model creation on EVERY turn
 * — "Provider Registry 中不存在 Provider: openai-3" + "Model creation failed",
 * which also stopped auto-retry and stalled the queue. A configured default
 * keeps the turn runnable; a missing MODEL on an owned provider still fails.
 */

interface FakeModelConfig {
  optionSpecs: { reasoningLevel: { values: string[] } };
}

function model(providerId: string, modelId: string, levels: string[] = ["medium"]): FakeModelConfig {
  return { optionSpecs: { reasoningLevel: { values: levels } } };
}

function registryWith(
  providers: Record<string, Record<string, FakeModelConfig>>,
  requireLevelFor: ReadonlySet<string> = new Set(),
): ProviderRegistryModelSource & { view: unknown } {
  const providerIds = Object.keys(providers);
  return {
    view: { providers: providerIds.map((id) => ({ providerId: id, models: Object.keys(providers[id]!) })) },
    getView: () => ({ providers: providerIds.map((id) => ({ providerId: id, models: [] })) }) as never,
    getProvider: (providerId: string) =>
      providers[providerId]
        ? ({ providerId, config: { access: { type: "api-key" } } } as never)
        : undefined,
    getModel: (providerId: string, modelId: string) =>
      providers[providerId]?.[modelId]
        ? ({ modelId, config: providers[providerId]![modelId] } as never)
        : undefined,
    validateSelection: (selection: ModelSelection) => {
      if (!providers[selection.providerId]) {
        return { ok: false, code: "provider-not-found", providerId: selection.providerId } as never;
      }
      const config = providers[selection.providerId]![selection.modelId];
      if (!config) {
        return {
          ok: false,
          code: "model-not-found",
          providerId: selection.providerId,
          modelId: selection.modelId,
        } as never;
      }
      const level = selection.options?.reasoningLevel;
      if (!level && requireLevelFor.has(`${selection.providerId}/${selection.modelId}`)) {
        return {
          ok: false,
          code: "reasoning-level-missing",
          providerId: selection.providerId,
          modelId: selection.modelId,
        } as never;
      }
      if (level && !config.optionSpecs.reasoningLevel.values.includes(level)) {
        return {
          ok: false,
          code: "reasoning-level-not-supported",
          providerId: selection.providerId,
          modelId: selection.modelId,
          reasoningLevel: level,
        } as never;
      }
      return { ok: true } as never;
    },
    onDidChange: () => () => undefined,
  };
}

function runtimeFor(
  providers: Record<string, Record<string, FakeModelConfig>>,
  options: {
    fallbackSelection?: ModelSelection;
    substituted?: Array<[string, string]>;
    requireLevelFor?: ReadonlySet<string>;
  } = {},
) {
  const created: Array<{ providerId: string; modelId: string; reasoningLevel?: string }> = [];
  const runtime = new ApiProviderModelRuntime({
    registry: registryWith(providers, options.requireLevelFor),
    modelAdapter: {
      createModel: (input: {
        providerId: string;
        modelId: string;
        options?: { reasoningLevel?: string };
      }) => {
        created.push({
          providerId: input.providerId,
          modelId: input.modelId,
          ...(input.options?.reasoningLevel ? { reasoningLevel: input.options.reasoningLevel } : {}),
        });
        return { __fakeModel: true } as unknown as Model;
      },
    },
    ...(options.fallbackSelection ? { fallbackSelection: options.fallbackSelection } : {}),
    ...(options.substituted
      ? {
          onSubstitute: (requested: ModelSelection, used: ModelSelection) => {
            options.substituted!.push([requested.providerId, used.providerId]);
          },
        }
      : {}),
  });
  runtime.start();
  return { runtime, created };
}

const WORKING = { "openai-2": { "gpt-5": model("openai-2", "gpt-5") } };

test("T-673: a provider the registry no longer owns falls back to the configured default", () => {
  const substituted: Array<[string, string]> = [];
  const { runtime, created } = runtimeFor(WORKING, {
    fallbackSelection: { providerId: "openai-2", modelId: "gpt-5" },
    substituted,
  });

  const built = runtime.modelFactory({
    selection: { providerId: "openai-3", modelId: "some-model" },
  } as never);

  assert.ok(built, "a model is still created for the turn");
  assert.deepEqual(created, [
    { providerId: "openai-2", modelId: "gpt-5", reasoningLevel: "medium" },
  ]);
  assert.deepEqual(substituted, [["openai-3", "openai-2"]], "the substitution is observable");
});

test("T-673: without a usable default the missing provider is still an honest error", () => {
  const { runtime } = runtimeFor(WORKING);
  assert.throws(
    () => runtime.modelFactory({ selection: { providerId: "openai-3", modelId: "x" } } as never),
    /Provider "openai-3" is not in the provider list/,
  );
});

test("T-673: a missing model on an OWNED provider never falls back", () => {
  const { runtime } = runtimeFor(WORKING, {
    fallbackSelection: { providerId: "openai-2", modelId: "gpt-5" },
  });
  assert.throws(
    () =>
      runtime.modelFactory({
        selection: { providerId: "openai-2", modelId: "deleted-model" },
      } as never),
    /Provider "openai-2" does not offer the model "deleted-model"/,
  );
});

test("T-673: a valid selection is used verbatim and never substituted", () => {
  const substituted: Array<[string, string]> = [];
  const { runtime, created } = runtimeFor(WORKING, {
    fallbackSelection: { providerId: "other", modelId: "other" },
    substituted,
  });
  runtime.modelFactory({
    selection: { providerId: "openai-2", modelId: "gpt-5", options: { reasoningLevel: "medium" } },
  } as never);
  assert.deepEqual(created, [{ providerId: "openai-2", modelId: "gpt-5", reasoningLevel: "medium" }]);
  assert.deepEqual(substituted, []);
});

test("a reasoning-required model without a level is completed from the registry's lowest tier", () => {
  const substituted: Array<[string, string]> = [];
  const { runtime, created } = runtimeFor(
    { "tr-1": { "deepseek-r": model("tr-1", "deepseek-r", ["low", "medium", "high"]) } },
    { requireLevelFor: new Set(["tr-1/deepseek-r"]), substituted },
  );

  const built = runtime.modelFactory({
    selection: { providerId: "tr-1", modelId: "deepseek-r" },
  } as never);

  assert.ok(built, "a one-shot consult selection cannot brick a reasoning model");
  assert.deepEqual(created, [
    { providerId: "tr-1", modelId: "deepseek-r", reasoningLevel: "low" },
  ]);
  assert.deepEqual(substituted, [["tr-1", "tr-1"]], "the level completion is observable");
});

test("an explicit reasoning level on a reasoning-required model is used verbatim", () => {
  const substituted: Array<[string, string]> = [];
  const { runtime, created } = runtimeFor(
    { "tr-1": { "deepseek-r": model("tr-1", "deepseek-r", ["low", "medium", "high"]) } },
    { requireLevelFor: new Set(["tr-1/deepseek-r"]), substituted },
  );
  runtime.modelFactory({
    selection: { providerId: "tr-1", modelId: "deepseek-r", options: { reasoningLevel: "high" } },
  } as never);
  assert.deepEqual(created, [
    { providerId: "tr-1", modelId: "deepseek-r", reasoningLevel: "high" },
  ]);
  assert.deepEqual(substituted, []);
});

test("an unsupported reasoning level value is still an honest error", () => {
  const { runtime } = runtimeFor(
    { "tr-1": { "deepseek-r": model("tr-1", "deepseek-r", ["low", "medium"]) } },
    { requireLevelFor: new Set(["tr-1/deepseek-r"]) },
  );
  assert.throws(
    () =>
      runtime.modelFactory({
        selection: { providerId: "tr-1", modelId: "deepseek-r", options: { reasoningLevel: "ultra" } },
      } as never),
    /未选择思考档位|reasoning/i,
  );
});
