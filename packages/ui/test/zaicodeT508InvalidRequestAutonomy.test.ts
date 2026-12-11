// In-memory localStorage mock for Node test runner (module graph touches it).
if (typeof (globalThis as any).localStorage === "undefined" || !(globalThis as any).localStorage?.getItem) {
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (key: string) => (memStore.has(key) ? memStore.get(key)! : null),
    setItem: (key: string, val: string) => {
      memStore.set(key, String(val));
    },
    removeItem: (key: string) => {
      memStore.delete(key);
    },
    clear: () => {
      memStore.clear();
    },
    get length() {
      return memStore.size;
    },
    key: (i: number) => Array.from(memStore.keys())[i] ?? null,
  };
}

import assert from "node:assert/strict";
import test from "node:test";
import { planZaicodeReplayRecovery } from "../src/zaicode/zaicodeReplayRecovery.js";
import type { ZaicodeSessionBrief } from "../src/zaicode/zaicodeSessionBrief.js";

/**
 * SRC-362 / T-508: the field failure.
 *
 * The operator saw a turn that had already produced output end with
 *
 *   provider=new-provider provider_code=invalid_request model=SAIFREN
 *   reason=unknown retryable=false
 *
 * and "nothing retries by itself". The invalid-request owner was consulted only
 * for pre-commit failures, so a post-commit request-shaped rejection had no plan
 * at all and the work parked. A continuation on a different route replays
 * nothing (T-505), so it is the admissible recovery; a whole-turn resend stays
 * forbidden (T-500).
 */
function brief(overrides: Partial<ZaicodeSessionBrief> = {}): ZaicodeSessionBrief {
  return {
    sessionId: "sess_t508_field",
    projectKey: "proj_t508",
    title: "T-508",
    workspacePath: "/workspace",
    running: false,
    waiting: false,
    failed: true,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1000,
    model: "new-provider/SAIFREN",
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    queue: null,
    ...overrides,
  };
}

const fieldFailure = {
  code: "invalid_model_request",
  reason: "unknown",
  providerErrorCode: "invalid_request",
  providerId: "new-provider",
  modelId: "SAIFREN",
  retryable: false,
  at: 7,
} as const;

test("T-508: a post-commit generic invalid_request continues on a compatible route", () => {
  const plan = planZaicodeReplayRecovery(
    brief({
      failure: {
        ...fieldFailure,
        streamOutputCommitted: true,
        // The turn provably committed text (T-501 vocabulary). An UNKNOWN effect
        // still fails closed and is covered by the next test.
        commitProvenance: "PARTIAL_TEXT",
      },
    }),
  );
  assert.ok(plan !== undefined, "the failure must produce a plan, never an empty answer");
  assert.equal(
    plan.action,
    "switch-route",
    "a committed turn whose next request was rejected must continue elsewhere instead of parking",
  );
});

test("T-508: a post-commit transport failure is still blocked, never rerouted", () => {
  const plan = planZaicodeReplayRecovery(
    brief({
      failure: {
        code: "stream_transport_error",
        reason: "network_error",
        retryable: false,
        streamOutputCommitted: true,
        commitProvenance: "UNKNOWN_SIDE_EFFECT",
        at: 8,
      },
    }),
  );
  assert.ok(plan !== undefined);
  assert.equal(
    plan.action,
    "block",
    "a non-request failure with an unknown committed effect is never rerouted",
  );
});

test("T-508: an unknown committed effect still fails closed", () => {
  const plan = planZaicodeReplayRecovery(
    brief({
      failure: {
        ...fieldFailure,
        streamOutputCommitted: true,
        commitProvenance: "UNKNOWN_SIDE_EFFECT",
      },
    }),
  );
  assert.ok(plan !== undefined);
  assert.equal(plan.action, "block", "an unbounded committed effect is never rerouted");
});

test("T-508: a pre-commit generic invalid_request keeps its switch-route", () => {
  const plan = planZaicodeReplayRecovery(
    brief({
      failure: {
        ...fieldFailure,
        streamOutputCommitted: false,
        commitProvenance: "NO_OUTPUT",
      },
    }),
  );
  assert.ok(plan !== undefined);
  assert.equal(plan.action, "switch-route");
});
