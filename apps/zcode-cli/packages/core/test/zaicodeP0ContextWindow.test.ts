import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompactModelMessage } from "../src/compact/manual.js";
import {
  DEFAULT_COMPACT_CONTEXT_WINDOW,
  shouldAutoCompact,
} from "../src/compact/policy.js";
import type { AutoCompactPolicyConfig } from "../src/compact/policy.js";
import {
  ZAICODE_COMPACT_ECONOMY_PRESET_TOKENS,
  resolveZaicodeCompactCeilingPolicy,
} from "../src/compact/zaicode-context-ceiling.js";
import { buildAgentAutoCompactPolicyConfig } from "../src/runtime/methods/compact-policy-config.js";
import { buildZaicodeCompactContextSpawnEnv } from "@zcode/shared";

/**
 * P0 context-window repair: the 200k ZAICODE value is an explicit economy preset, never a
 * hidden default. These tests assert the threshold `shouldAutoCompact` actually compares
 * provider usage against, not only the environment string.
 */

const MESSAGES: CompactModelMessage[] = [
  { role: "user", content: "first" },
  { role: "assistant", content: "answer one" },
  { role: "user", content: "second" },
  { role: "assistant", content: "answer two" },
];

const ENV_KEYS = ["ZCODE_ZAICODE_MODE", "ZAICODE_COMPACT_CONTEXT_TOKENS"] as const;

function withZaicodeEnv<T>(
  env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  run: () => T,
): T {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of ENV_KEYS) {
    const value = key in env ? env[key] : key === "ZCODE_ZAICODE_MODE" ? "1" : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function decide(config: AutoCompactPolicyConfig, tokenCount: number) {
  return shouldAutoCompact({
    messages: MESSAGES,
    config,
    tokenOverride: { source: "provider_usage", tokenCount },
  });
}

function policyFor(window: number | undefined, maxOutputTokens = 64_000) {
  return buildAgentAutoCompactPolicyConfig({
    modelContextWindow: window,
    modelMaxOutputTokens: maxOutputTokens,
  });
}

test("a 1M-token model is not compacted at 200k when no ceiling is selected", () => {
  withZaicodeEnv({}, () => {
    const config = policyFor(1_000_000);
    assert.equal(config.contextWindow, 1_000_000);
    assert.equal(config.contextWindowSource, "model_metadata");
    assert.equal(config.zaicodeCeilingTokens, null);
    assert.match(config.zaicodeCeilingSource ?? "", /unset_model_window/);

    // 32k model output metadata is capped by the 21k preflight reserve.
    assert.equal(decide(config, 200_000).threshold, 1_000_000 - 21_000 - 13_000);
    const at200k = decide(config, 200_000);
    assert.equal(at200k.shouldCompact, false);
    assert.equal(at200k.reason, "below_threshold");

    const nearWindow = decide(config, 970_000);
    assert.equal(nearWindow.shouldCompact, true);
    assert.equal(nearWindow.reason, "above_threshold");
  });
});

test("200k is the threshold only after the operator selects the economy preset", () => {
  withZaicodeEnv(
    { ZAICODE_COMPACT_CONTEXT_TOKENS: String(ZAICODE_COMPACT_ECONOMY_PRESET_TOKENS) },
    () => {
      const config = policyFor(1_000_000);
      assert.equal(config.contextWindow, ZAICODE_COMPACT_ECONOMY_PRESET_TOKENS);
      assert.equal(config.contextWindowSource, "explicit_ceiling");
      assert.equal(config.zaicodeCeilingTokens, ZAICODE_COMPACT_ECONOMY_PRESET_TOKENS);

      const decision = decide(config, 170_000);
      assert.equal(decision.threshold, ZAICODE_COMPACT_ECONOMY_PRESET_TOKENS - 21_000 - 13_000);
      assert.equal(decision.shouldCompact, true);

      // The preset never raises a smaller model window.
      const smallModel = policyFor(128_000);
      assert.equal(smallModel.contextWindow, 128_000);
      assert.equal(smallModel.contextWindowSource, "model_metadata");
    },
  );
});

test("an explicit 0 restores the model window, including across an agent restart", () => {
  const spawnEnv = buildZaicodeCompactContextSpawnEnv(0);
  assert.deepEqual(spawnEnv, { ZAICODE_COMPACT_CONTEXT_TOKENS: "0" });
  withZaicodeEnv({ ...spawnEnv }, () => {
    const resolution = resolveZaicodeCompactCeilingPolicy();
    assert.equal(resolution.ceilingTokens, null);
    assert.equal(resolution.source, "explicit_model_window");
    assert.equal(policyFor(1_000_000).contextWindow, 1_000_000);
  });
  // Unset stays unset in the child: a restart cannot resurrect a hidden 200k ceiling.
  assert.deepEqual(buildZaicodeCompactContextSpawnEnv(undefined), {});
});

test("an explicit ceiling lowers the window but is never raised above the model", () => {
  withZaicodeEnv({ ZAICODE_COMPACT_CONTEXT_TOKENS: "400000" }, () => {
    assert.equal(policyFor(1_000_000).contextWindow, 400_000);
    assert.equal(policyFor(128_000).contextWindow, 128_000);
    assert.equal(policyFor(256_000).contextWindow, 256_000);
  });
  withZaicodeEnv({ ZAICODE_COMPACT_CONTEXT_TOKENS: "2000000" }, () => {
    assert.equal(policyFor(1_000_000).contextWindow, 1_000_000);
  });
});

test("invalid or too-small ceilings degrade to the model window, not to 200k", () => {
  for (const raw of ["1000", "abc", "-5", "1.5"]) {
    withZaicodeEnv({ ZAICODE_COMPACT_CONTEXT_TOKENS: raw }, () => {
      const decision = decide(policyFor(1_000_000), 200_000);
      assert.equal(decision.contextWindow, 1_000_000, `raw=${raw}`);
      assert.equal(decision.zaicodeCeilingTokens, null, `raw=${raw}`);
      assert.equal(decision.shouldCompact, false, `raw=${raw}`);
      assert.match(decision.zaicodeCeilingSource ?? "", /invalid_value|below_minimum/, `raw=${raw}`);
    });
  }
});

test("an unset ZAICODE mode ignores a leftover ceiling variable", () => {
  withZaicodeEnv(
    { ZCODE_ZAICODE_MODE: "0", ZAICODE_COMPACT_CONTEXT_TOKENS: "200000" },
    () => {
      const config = policyFor(1_000_000);
      assert.equal(config.contextWindow, 1_000_000);
      assert.equal(config.zaicodeCeilingTokens, null);
      assert.match(config.zaicodeCeilingSource ?? "", /not_zaicode_mode/);
    },
  );
});

test("runtime config and model metadata resolve by min instead of spread override", () => {
  withZaicodeEnv({}, () => {
    const smallerRuntime = buildAgentAutoCompactPolicyConfig({
      runtimeCompactionConfig: { contextWindow: 300_000 },
      modelContextWindow: 1_000_000,
      modelMaxOutputTokens: 64_000,
    });
    assert.equal(smallerRuntime.contextWindow, 300_000);
    assert.equal(smallerRuntime.contextWindowSource, "runtime_config");
    assert.equal(decide(smallerRuntime, 200_000).shouldCompact, false);
    assert.equal(decide(smallerRuntime, 280_000).shouldCompact, true);

    // A configured window can never exceed the provider-reported model window.
    const largerRuntime = buildAgentAutoCompactPolicyConfig({
      runtimeCompactionConfig: { contextWindow: 2_000_000 },
      modelContextWindow: 1_000_000,
      modelMaxOutputTokens: 64_000,
    });
    assert.equal(largerRuntime.contextWindow, 1_000_000);
    assert.equal(largerRuntime.contextWindowSource, "model_metadata");

    // A non-positive runtime window is invalid metadata, not a zero-token plan.
    const invalidRuntime = buildAgentAutoCompactPolicyConfig({
      runtimeCompactionConfig: { contextWindow: 0 },
      modelContextWindow: 1_000_000,
      modelMaxOutputTokens: 64_000,
    });
    assert.equal(invalidRuntime.contextWindow, 1_000_000);
    assert.ok(decide(invalidRuntime, 1).threshold > 0);
  });
});

test("unknown or non-positive model metadata keeps the documented 200k safe fallback", () => {
  withZaicodeEnv({}, () => {
    for (const window of [undefined, 0, -1, Number.NaN]) {
      const config = policyFor(window);
      // The builder does not fabricate a window; the policy resolves the safe fallback and
      // reports it as `fallback_default` so an unknown model never masquerades as a 1M model.
      assert.equal(config.contextWindowSource, "fallback_default", `window=${String(window)}`);
      const decision = decide(config, 200_000);
      assert.equal(decision.contextWindow, DEFAULT_COMPACT_CONTEXT_WINDOW, `window=${String(window)}`);
      assert.equal(decision.contextWindowSource, "fallback_default");
      assert.equal(decision.shouldCompact, true);
    }
  });
  // Even an explicit 400k ceiling cannot invent a window when metadata is missing.
  withZaicodeEnv({ ZAICODE_COMPACT_CONTEXT_TOKENS: "400000" }, () => {
    const config = policyFor(undefined);
    assert.equal(config.contextWindow, undefined);
    assert.equal(decide(config, 250_000).contextWindow, DEFAULT_COMPACT_CONTEXT_WINDOW);
  });
});

test("model output metadata shrinks the reserve before the buffer is applied", () => {
  withZaicodeEnv({}, () => {
    const config = policyFor(128_000, 16_000);
    assert.equal(decide(config, 1).threshold, 128_000 - 16_000 - 13_000);
  });
});

test("runtime compaction options survive the policy build", () => {
  withZaicodeEnv({}, () => {
    const config = buildAgentAutoCompactPolicyConfig({
      runtimeCompactionConfig: {
        enabled: false,
        bufferTokens: 5_000,
        thresholdPercentOverride: 80,
        maxConsecutiveFailures: 1,
        microcompact: { enabled: true },
      },
      modelContextWindow: 1_000_000,
      modelMaxOutputTokens: 64_000,
      modelContextBudgetStrategy: "preflight-v1",
    });
    assert.equal(config.enabled, false);
    assert.equal(config.bufferTokens, 5_000);
    assert.equal(config.thresholdPercentOverride, 80);
    assert.equal(config.maxConsecutiveFailures, 1);
    assert.deepEqual(config.microcompact, { enabled: true });
    assert.equal(config.modelContextBudgetStrategy, "preflight-v1");
    const decision = decide(config, 999_999);
    assert.equal(decision.shouldCompact, false);
    assert.equal(decision.reason, "disabled");
  });
});

test("the spawn env survives a settings round-trip and drives the next agent process", () => {
  const spawnEnv = buildZaicodeCompactContextSpawnEnv(400_000);
  assert.deepEqual(spawnEnv, { ZAICODE_COMPACT_CONTEXT_TOKENS: "400000" });
  withZaicodeEnv({ ...spawnEnv }, () => {
    const restarted = policyFor(1_000_000);
    assert.equal(restarted.contextWindow, 400_000);
    assert.equal(restarted.zaicodeCeilingTokens, 400_000);
    assert.equal(decide(restarted, 380_000).shouldCompact, true);
  });
});
