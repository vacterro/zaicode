import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createModelSelectionService } from "@zcode/services/node";
import {
  appSettingsPatchSchema,
  classifyProviderFailure,
  isZaicodeFreeModel,
  isZaicodeTrustedFreeRoute,
  openProviderQuotaCircuit,
  pickZaicodeFallbackRoute,
  pickZaicodeIndependentFreeRoute,
  providerQuotaCircuit,
  providerQuotaCircuitScope,
  resetAllRouteHealth,
  resetProviderQuotaCircuits,
} from "@zcode/shared";
import { withZaicodeFallbackLevel } from "../src/settings/ZaicodeFallbackSettings.js";
import { pickZaicodeFallbackModel } from "../src/zaicode/zaicodeModelFallback.js";

/** T-52: work never moves onto a paid model by itself, and the operator sets the order. */
const NOW = 1_760_000_000_000;
const GATEWAY = "openai-3";
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214-free";
/** The same model as runcomputer names it: a free-sounding name and nothing more since T-52 runcomputer removal. */
const BARE = "deepseek-v4.1-flash-1214-free";
/** A second operator account on the same direct free route. */
const SECOND = "second";
const model = (modelId: string, supportsToolCall = true) => ({
  modelId,
  config: { properties: { supportsToolCall } },
});
const view = {
  preferredSelection: { providerId: GATEWAY, modelId: "gpt-6-astra" },
  providers: [
    {
      providerId: GATEWAY,
      providerName: "Gateway",
      config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } },
      models: ["gpt-6-astra", "gpt-5.4-nano", DEEPSEEK, BARE].map((id) => model(id)),
    },
    { providerId: SECOND, config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [model(DEEPSEEK)] },
  ],
};
const route = (modelId: string, providerId = GATEWAY) => ({ providerId, modelId });
const spare = route(DEEPSEEK, SECOND);

beforeEach(() => {
  resetAllRouteHealth();
  resetProviderQuotaCircuits();
});

test("T52-1: discovery hints do not authorize execution", () => {
  for (const id of [DEEPSEEK, BARE, "SAIFREN", "SAIFREN$high", "kilo-auto/free", "a/b:free", `${BARE}$max`]) {
    assert.equal(isZaicodeFreeModel(id), true, id);
  }
  for (const id of ["gpt-6-astra", "SAIOPP", "freebuff-pro", "vendor/freedom", "carefree", "", null, undefined]) {
    assert.equal(isZaicodeFreeModel(id), false, String(id));
  }
});

test("T52-2: a spent free model hands over to the next free one, never to the paid list or default", () => {
  const next = pickZaicodeFallbackModel(view, route(DEEPSEEK), NOW, { requiresToolCall: true });
  assert.deepEqual(next, spare);
  openProviderQuotaCircuit({ ...spare, scope: "MODEL_SCOPE", now: NOW });
  assert.equal(pickZaicodeFallbackModel(view, route(DEEPSEEK), NOW), null, "paid models are left: the work waits");
});

test("T52-3: the operator's levels are followed in order and nothing outside them is used", () => {
  const providers = [...view.providers, { providerId: "other", config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [model(DEEPSEEK)] }];
  const chain = { providers, fallbackSelections: [spare, route(DEEPSEEK, "other"), route(DEEPSEEK)] };
  const pick = (exclude?: ReturnType<typeof route>) => pickZaicodeFallbackRoute(chain, { exclude, now: NOW });
  assert.deepEqual(pick(), spare);
  assert.deepEqual(pick(spare), route(DEEPSEEK, "other"));
  openProviderQuotaCircuit({ providerId: "other", now: NOW });
  assert.deepEqual(pick(spare), route(DEEPSEEK));
  openProviderQuotaCircuit({ ...route(DEEPSEEK), scope: "MODEL_SCOPE", now: NOW });
  assert.equal(pick(spare), null);
  assert.equal(
    pickZaicodeFallbackRoute({ providers, fallbackSelections: [spare] }, { exclude: spare, now: NOW }),
    null,
    "a short list is a limit, not a hint",
  );
});

test("T52-4: a level that is paid, gone or cannot do the work is stepped over", () => {
  const providers = [{ ...view.providers[0]!, models: [model("gpt-6-astra"), model(DEEPSEEK, false)] }, view.providers[1]!];
  const fallbackSelections = [route("gpt-6-astra"), route("removed-free"), route(DEEPSEEK), spare];
  assert.deepEqual(
    pickZaicodeFallbackRoute({ providers, fallbackSelections }, { now: NOW, requirements: { requiresToolCall: true } }),
    spare,
  );
});

test("T52-5: one free model's limit leaves its free neighbours open; a spent balance closes only paid ones", () => {
  const scope = (modelId: string, classification: "PLAN_EXHAUSTED" | "PROVIDER_UNAVAILABLE") =>
    providerQuotaCircuitScope({ providerId: GATEWAY, modelId, classification });
  assert.equal(scope(DEEPSEEK, "PLAN_EXHAUSTED"), "MODEL_SCOPE");
  assert.equal(scope("gpt-6-astra", "PLAN_EXHAUSTED"), "PROVIDER_SCOPE");
  assert.equal(scope(DEEPSEEK, "PROVIDER_UNAVAILABLE"), "PROVIDER_SCOPE", "a dead provider is dead for all");

  openProviderQuotaCircuit({
    ...route("gpt-6-astra"),
    scope: "PROVIDER_SCOPE",
    classification: "CREDITS_EXHAUSTED",
    now: NOW,
  });
  assert.ok(providerQuotaCircuit(GATEWAY, "gpt-5.4-nano", NOW), "the paid sibling is held too");
  assert.equal(providerQuotaCircuit(GATEWAY, DEEPSEEK, NOW), null);
  assert.deepEqual(pickZaicodeFallbackModel(view, route("gpt-6-astra"), NOW), route(DEEPSEEK));
});

test("T52-6: HTTP 402 is a spent balance, whatever the words", () => {
  const message = "Insufficient balance for the estimated cost of this request. Please top up first.";
  assert.equal(classifyProviderFailure({ statusCode: 402, message }), "CREDITS_EXHAUSTED");
  assert.equal(classifyProviderFailure({ statusCode: 402 }), "CREDITS_EXHAUSTED");
});

test("T52-7: the settings keep up to three levels and a cleared one lets the next move up", () => {
  assert.deepEqual(withZaicodeFallbackLevel([], 0, "p/a-free"), ["p/a-free"]);
  assert.deepEqual(withZaicodeFallbackLevel(["p/a", "p/b", "p/c"], 1, ""), ["p/a", "p/c"]);
  assert.deepEqual(withZaicodeFallbackLevel(["p/a", "p/b"], 2, "p/c"), ["p/a", "p/b", "p/c"]);
  const levels = (count: number) =>
    appSettingsPatchSchema.safeParse({ zaicodeFallbackModels: Array.from({ length: count }, (_, n) => route(`m${n}`)) })
      .success;
  assert.deepEqual([levels(0), levels(3), levels(4)], [true, true, false]);
});

test("T52-8: the model view carries the saved order to the chat and to the job queue, live", async () => {
  const facade = { getView: () => ({ revision: 1, providers: view.providers }), onDidChange: () => () => {} };
  let saved: ReturnType<typeof route>[] | undefined;
  let changed = () => {};
  const service = createModelSelectionService(facade as never, undefined, undefined, {
    read: async () => saved,
    onDidChange: (listener) => ((changed = listener), () => {}),
  });
  assert.equal((await service.getView()).fallbackSelections, undefined);
  const update = new Promise<unknown>((resolve) => service.onDidChange((next) => resolve(next.fallbackSelections)));
  saved = [spare];
  changed();
  assert.deepEqual(await update, [spare]);
  assert.deepEqual(pickZaicodeFallbackRoute(await service.getView(), { now: NOW }), spare);
  service.dispose();
});

test("T52-9: free names, saved levels and unverified router aliases cannot authorize spend", () => {
  for (const modelId of ["SAIFREN", "custom:free", DEEPSEEK]) {
    const providers = [{ providerId: GATEWAY, config: { api: { baseUrl: "https://api.tokenrouter.com.evil/v1" } }, models: [model(modelId)] }];
    assert.equal(pickZaicodeFallbackRoute({ providers, fallbackSelections: [route(modelId)] }), null);
  }
});

test("T52-10: the direct route must satisfy reasoning, context and every input format", () => {
  for (const requirements of [
    { requiresImage: true }, { requiresAudio: true }, { requiresVideo: true },
    { requiresPdf: true }, { requiresReasoning: true }, { minContextWindow: 8192 },
  ]) assert.equal(pickZaicodeFallbackRoute(view, { requirements }), null);
  const mismatch = { providers: [{ ...view.providers[0]!, models: [model(BARE)] }] };
  assert.equal(pickZaicodeFallbackRoute(mismatch), null);
});

test("T52-11: runcomputer bills, so it is no free route under any name or level", () => {
  const runcomputer = { providerId: "rc", config: { api: { baseUrl: "https://api.runcomputer.id/v1" } }, models: [model(BARE), model(DEEPSEEK)] };
  for (const id of [BARE, DEEPSEEK]) assert.equal(isZaicodeTrustedFreeRoute(runcomputer, id), false, id);
  assert.equal(isZaicodeTrustedFreeRoute(view.providers[1]!, DEEPSEEK), true);
  const chain = { providers: [runcomputer], fallbackSelections: [route(BARE, "rc"), route(DEEPSEEK, "rc")] };
  assert.equal(pickZaicodeFallbackRoute(chain, { now: NOW }), null);
  assert.equal(pickZaicodeFallbackRoute({ providers: [runcomputer] }, { now: NOW }), null);
});

test("T52-12: GLM is the second free model on the direct route; its paid twin is no free route", () => {
  const GLM = "z-ai/glm-5.3-flash-free";
  const tokenrouter = (models: string[]) => ({
    providerId: "tr",
    config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } },
    models: models.map((id) => model(id)),
  });
  const both = tokenrouter(["gpt-6-astra", "z-ai/glm-5.3-flash", GLM, DEEPSEEK]);
  assert.equal(isZaicodeTrustedFreeRoute(both, GLM), true);
  for (const paid of ["z-ai/glm-5.3-flash", "z-ai/glm-5.3", "glm-5.3-flash-free"])
    assert.equal(isZaicodeTrustedFreeRoute(both, paid), false, paid);
  // The operator prefers DeepSeek: it goes first even when the provider lists GLM before it.
  assert.deepEqual(pickZaicodeFallbackRoute({ providers: [both] }, { now: NOW }), { providerId: "tr", modelId: DEEPSEEK });
  // DeepSeek fails: GLM, never the paid twin.
  assert.deepEqual(
    pickZaicodeFallbackRoute({ providers: [both] }, { now: NOW, exclude: { providerId: "tr", modelId: DEEPSEEK } }),
    { providerId: "tr", modelId: GLM },
  );
  // A saved list is the operator's own order and is kept as saved.
  assert.deepEqual(
    pickZaicodeFallbackRoute({ providers: [both], fallbackSelections: [route(GLM, "tr"), route(DEEPSEEK, "tr")] }, { now: NOW }),
    { providerId: "tr", modelId: GLM },
  );
  // The same GLM on a billing host is no free route.
  const runcomputer = { ...tokenrouter([GLM]), providerId: "rc", config: { api: { baseUrl: "https://api.runcomputer.id/v1" } } };
  assert.equal(isZaicodeTrustedFreeRoute(runcomputer, GLM), false);
});

test("T52-13: a stalled free job starts fresh on the other free model; a paid choice is never swapped", () => {
  const GLM = "z-ai/glm-5.3-flash-free";
  const tr = { providerId: "tr", config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [model(DEEPSEEK), model(GLM)] };
  // A second account with DeepSeek is the same model, not an independent view.
  const second = { providerId: "tr2", config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [model(DEEPSEEK)] };
  const paid = { providerId: "paid", config: { api: { baseUrl: "https://api.example.com/v1" } }, models: [model("gpt-6-astra")] };
  const v = { providers: [second, tr, paid] };
  assert.deepEqual(pickZaicodeIndependentFreeRoute(v, { providerId: "tr2", modelId: DEEPSEEK }, { now: NOW }), { providerId: "tr", modelId: GLM });
  assert.deepEqual(pickZaicodeIndependentFreeRoute(v, { providerId: "tr", modelId: GLM }, { now: NOW }), { providerId: "tr2", modelId: DEEPSEEK });
  assert.equal(pickZaicodeIndependentFreeRoute(v, { providerId: "paid", modelId: "gpt-6-astra" }, { now: NOW }), null);
  // No other free model listed: the route stays.
  assert.equal(pickZaicodeIndependentFreeRoute({ providers: [second] }, { providerId: "tr2", modelId: DEEPSEEK }, { now: NOW }), null);
});
