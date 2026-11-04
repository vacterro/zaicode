import assert from "node:assert/strict";
import test from "node:test";
import {
  ModelConfigRules,
  ProviderConfigMap,
  ProviderTemplateMap,
  type AccountProviderConfigSnapshot,
  type ProviderConfigSnapshot,
} from "@zcode/provider";
import type { ProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { ProviderRuntime } from "../src/model-provider/providerRuntime.js";

// T-470: a failing remote built-in rule refresh must not reject the whole
// settings refresh. The packaged boot showed 22 repeated
// "ZCode Built-in cdn: invalid schema at providerRules.8.config.access.mode"
// root-level errors because refreshSources() rethrew the download failure after
// the registry had already refreshed successfully.

function snapshot(revision: string): ProviderConfigSnapshot {
  return {
    revision,
    zcodeBuiltinRevision: revision,
    personalRevision: revision,
    zcodeBuiltinProviders: ProviderConfigMap.empty(),
    zcodeBuiltinProviderTemplates: ProviderTemplateMap.empty(),
    personalProviders: ProviderConfigMap.empty(),
    zcodeBuiltinModelRules: ModelConfigRules.empty(),
    personalModels: ModelConfigRules.empty(),
  };
}

function accountSnapshot(revision: string): AccountProviderConfigSnapshot {
  return {
    revision,
    basedOnZCodeBuiltinRevision: revision,
    providers: ProviderConfigMap.empty(),
  };
}

// Minimal config runtime: only the members ProviderRuntime actually touches.
function fakeConfigRuntime(refreshFails: boolean): ProviderConfigRuntime {
  const read = async () => snapshot("1");
  const noop = async () => snapshot("1");
  return {
    configService: {
      read,
      onDidChange: () => () => {},
      dispose: () => {},
      // createSettingsMutationTarget binds every mutation member, so the fake must
      // expose them all; none is exercised by this test.
      createPersonalProvider: noop,
      savePersonalProviderOverlay: noop,
      deletePersonalProvider: noop,
      reorderPersonalProviders: noop,
      reorderPersonalModels: noop,
      addPersonalModel: noop,
      renamePersonalModel: noop,
      deletePersonalModel: noop,
      setPersonalModelEnabled: noop,
      savePersonalModelDraft: noop,
    },
    start: async () => {},
    dispose: () => {},
    onDidCheckZCodeBuiltin: () => () => {},
    refreshZCodeBuiltin: async () => {
      if (refreshFails) {
        throw new Error(
          "ZCode Built-in cdn: invalid schema at providerRules.8.config.access.mode (invalid_value)",
        );
      }
      return "updated";
    },
  } as unknown as ProviderConfigRuntime;
}

function buildRuntime(refreshFails: boolean) {
  const configRuntime = fakeConfigRuntime(refreshFails);
  const accountSource = {
    read: async () => accountSnapshot("1"),
    onDidChange: () => () => {},
    refresh: async () => accountSnapshot("1"),
  };
  // ProviderRuntime owns its registry and facade; drive only the public surface
  // that Root.tsx uses, so the assertion targets the shipped wiring.
  const runtime = new ProviderRuntime({
    configRuntime,
    accountSource: accountSource as never,
  });
  return { runtime };
}

test("T-470 RED: a failed remote rule refresh must not reject the settings refresh", async () => {
  const { runtime } = buildRuntime(true);
  try {
    await runtime.start();
    // The shipped path Root.tsx calls: providerSettingsService.refresh(...).
    // Before the fix this rejected with the raw CDN schema error, which Root
    // logged as "[Root] 刷新 Provider Runtime 失败:" on every boot attempt.
    await assert.doesNotReject(
      () => runtime.providerSettings.refresh("root-provider-state-refresh"),
      "a broken remote CDN rule must degrade, not reject the whole provider refresh",
    );
    // Degrading must not discard the good local registry.
    assert.ok(
      runtime.registryService.getSnapshot(),
      "the registry still publishes a snapshot built from local config",
    );
  } finally {
    runtime.dispose();
  }
});

test("T-470 GREEN control: a healthy remote refresh still resolves", async () => {
  const { runtime } = buildRuntime(false);
  try {
    await runtime.start();
    const view = await runtime.providerSettings.refresh("root-provider-state-refresh");
    assert.ok(view, "healthy refresh returns a settings view");
  } finally {
    runtime.dispose();
  }
});

test("T-470 bounded: a persistent source failure warns once, and recovery re-arms it", async () => {
  let refreshFails = true;
  const configRuntime = fakeConfigRuntime(true);
  (configRuntime as unknown as { refreshZCodeBuiltin: () => Promise<string> }).refreshZCodeBuiltin =
    async () => {
      if (refreshFails) {
        throw new Error(
          "ZCode Built-in cdn: invalid schema at providerRules.8.config.access.mode (invalid_value)",
        );
      }
      return "updated";
    };
  const accountSource = {
    read: async () => accountSnapshot("1"),
    onDidChange: () => () => {},
    refresh: async () => accountSnapshot("1"),
  };
  const runtime = new ProviderRuntime({
    configRuntime,
    accountSource: accountSource as never,
  });

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (String(args[1] ?? "").includes("Provider 来源刷新失败")) warnings.push(String(args[1]));
    else originalWarn(...args);
  };
  try {
    await runtime.start();
    for (let i = 0; i < 5; i += 1) {
      await runtime.providerSettings.refresh("root-provider-state-refresh");
    }
    assert.equal(warnings.length, 1, "the same source failure is reported once, not per refresh");

    refreshFails = false;
    await runtime.providerSettings.refresh("root-provider-state-refresh");
    refreshFails = true;
    await runtime.providerSettings.refresh("root-provider-state-refresh");
    assert.equal(
      warnings.length,
      2,
      "a recovery re-arms the diagnostic so a later recurrence is still visible",
    );
  } finally {
    console.warn = originalWarn;
    runtime.dispose();
  }
});
