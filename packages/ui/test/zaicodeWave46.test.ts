import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_FREE_PROVIDERS,
  planZaicodeFreeProviders,
  zaicodeFreeModelsFromListing,
} from "@zcode/shared";
test("provider plan: an empty router gets every keyless provider only; a complete one gets nothing", () => {
  const empty = planZaicodeFreeProviders({ nodes: [], connections: [] });
  const keyless = ZAICODE_FREE_PROVIDERS.filter((provider) => provider.keyless);
  assert.equal(empty.filter((step) => step.kind === "create-node").length, keyless.length);
  assert.equal(empty.filter((step) => step.kind === "create-connection").length, keyless.length);
  assert.equal(empty.length, keyless.length * 2);
  const nodes = keyless.map((provider, index) => ({ id: `n${index}`, prefix: provider.prefix, baseUrl: provider.baseUrl }));
  const connections = nodes.map((node, index) => ({ id: `c${index}`, provider: node.id }));
  assert.deepEqual(planZaicodeFreeProviders({ nodes, connections }), []);
});

test("provider plan: the operator's own node for the same URL is reused", () => {
  const kilo = ZAICODE_FREE_PROVIDERS.find((provider) => provider.id === "kilo")!;
  const plan = planZaicodeFreeProviders({
    nodes: [{ id: "mine", prefix: "kilopass", baseUrl: `${kilo.baseUrl}/` }],
    connections: [{ id: "c", provider: "mine" }],
  });
  assert.ok(!plan.some(step => step.kind === "create-node" && step.provider.id === kilo.id));
});

test("free models from each provider's own list; paid and non-chat models are never picked", () => {
  const kilo = zaicodeFreeModelsFromListing("kilo", {
    data: [
      { id: "kilo-auto/free" },
      { id: "qwen/qwen3.8-27b:free" },
      { id: "nvidia/nemotron-3.5-content-safety:free" },
      { id: "paid/x", pricing: { prompt: "0.000001", completion: "0.000002" } },
      { id: "promo/y", pricing: { prompt: "0", completion: "0" } },
      { id: "google/lyria-3-pro-preview", pricing: { prompt: "0", completion: "0" } },
    ],
  });
  assert.deepEqual(kilo, ["kilo-auto/free", "qwen/qwen3.8-27b:free", "promo/y"]);
  assert.deepEqual(zaicodeFreeModelsFromListing("pollinations", [{ name: "openai-fast", tier: "anonymous" }, { name: "big", tier: "seed" }]), ["openai-fast"]);
  assert.deepEqual(zaicodeFreeModelsFromListing("opencode", { data: [{ id: "big-pickle" }, { id: "north-mini-code-free" }] }), ["north-mini-code-free"]);
  assert.deepEqual(zaicodeFreeModelsFromListing("llm7", { data: [{ id: "GLM-5.3-Flash" }] }), [], "no guessing on LLM7");
  assert.deepEqual(zaicodeFreeModelsFromListing("groq", { data: [{ id: "llama-4" }, { id: "whisper-large-v3" }] }), ["llama-4"]);
  assert.deepEqual(zaicodeFreeModelsFromListing("kilo", "junk"), []);
});

test("T51 setup links the router without injecting models or replacing defaults", async () => {
  const storage = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  g.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  const host = { requestedMode: "auto", mode: "isolated", url: "http://127.0.0.1:20138", dataDir: "x", packageDir: "p", managed: true, running: true, pid: 1, restarts: 0, lastError: null, startedAt: 1, logFile: null };
  const asked: unknown[] = [];
  g.window = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    zcode: {
      getZaicodeRouterHost: async () => host,
      getZaicodeSubscriptionProxy: async () => ({ url: "http://127.0.0.1:20200", token: "fixture-proxy-key" }),
      getZaicodeFreeScanInfo: async () => ({ lastScanAt: null }),
      bootstrapZaicodeRouter: async (options: unknown) => {
        asked.push(options);
        return { ok: true, host, apiKey: "sk-zaicode", steps: [], firstToken: { ok: true, detail: "answered in 1.0 s", servedBy: "m" } };
      },
    },
  };
  const providers: { providerId: string; providerName: string; personalConfig: object; effectiveConfig: object; models: { modelId: string }[] }[] = [];
  const created: unknown[] = [];
  const models: string[] = [];
  const service = {
    getView: async () => ({
      providers: providers.map((provider) => ({
        ...provider,
        templateId: undefined,
        executable: true,
        enabled: true,
        accountState: undefined,
        issues: [],
        models: provider.models.map((model) => ({ kind: "personal", modelId: model.modelId, builtin: false, effectiveBuiltinConfig: {}, personalConfig: {}, effectiveConfig: {} })),
      })),
    }),
    createPersonalProvider: async (input: { providerName: string; initialConfig: { api: object } }) => {
      created.push(input);
      providers.push({ providerId: "p1", providerName: input.providerName, personalConfig: {}, effectiveConfig: input.initialConfig, models: [] });
      return { providerId: "p1" };
    },
    addPersonalModel: async (providerId: string, modelId: string) => {
      models.push(`${providerId}/${modelId}`);
      providers[0]!.models.push({ modelId });
      return {};
    },
  };
  const { runZaicodeRouterSetup } = await import("../src/zaicode/useZaicodeRouterAutoSetup.js");
  const result = await runZaicodeRouterSetup(service as never, "setup");
  assert.equal(result?.ok, true);
  assert.deepEqual(asked, [{ needKey: true }], "no provider yet: the router is asked for ZAICODE's key");
  assert.deepEqual(created, [
    {
      providerName: "SAIRoute",
      initialConfig: { access: { type: "api-key", apiKey: "fixture-proxy-key" }, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:20200/router/v1" } },
    },
  ]);
  assert.deepEqual(models, []);
  assert.equal(storage.has("zaicode-default-model"), false);
  providers[0]!.models.push({ modelId: "SAIFREN" });
  storage.set("zaicode-default-model", "existing");
  // Second start: the provider is there and points at the router -> no key asked, nothing created.
  asked.length = 0;
  await runZaicodeRouterSetup(service as never, "setup");
  assert.deepEqual(asked, [{ needKey: false }]);
  assert.equal(created.length, 1);
  assert.equal(storage.get("zaicode-default-model"), "existing");
  assert.deepEqual(providers[0]!.models, [{ modelId: "SAIFREN" }]);
});
