import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { InvalidRequestRecoveryDecision, ReplaySafetyDecision } from "@zcode/shared";

/**
 * T-826: an automatic recovery says why in the operator's language. The notice, the retry
 * chip and the session row printed the decision module's English line, or its code.
 */

(globalThis as { __ZAICODE_PRODUCT_MODE__?: boolean }).__ZAICODE_PRODUCT_MODE__ = true;
const stored = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() {
    return stored.size;
  },
  key: (index: number) => [...stored.keys()][index] ?? null,
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
};
const { MESSAGES } = await import("../src/i18n/messages.js");
const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { loadLocaleMessages } = await import("../src/i18n/localeMessages.js");
const { getZaicodeRecoveryStatus } = await import("../src/zaicode/zaicodeBackgroundSupervisor.js");
const { ZAICODE_RECOVERY_BADGES, zaicodeRecoveryReason, zaicodeRecoveryReasonOf } =
  await import("../src/zaicode/zaicodeRecoveryWords.js");
const { modelFailureMessageId } = await import("../src/lib/modelFailureWords.js");
const { ZaicodeAutoRetryNotice } = await import("../src/zaicode/ZaicodeAutoRetryNotice.js");
type Brief = Parameters<typeof getZaicodeRecoveryStatus>[0];

const DECISIONS: Record<ReplaySafetyDecision | InvalidRequestRecoveryDecision, true> = {
  BLOCK_OPERATOR_STOP: true,
  BLOCK_AUTHORIZATION: true,
  BLOCK_POLICY_REFUSAL: true,
  BLOCK_UNKNOWN: true,
  BLOCK_UNKNOWN_OUTCOME: true,
  BLOCK_UNSAFE_REPLAY: true,
  BLOCK_UNSAFE_WHOLE_TURN_REPLAY: true,
  TERMINAL_UNRECOVERABLE: true,
  WAIT_FOR_RUNNING_EXECUTION: true,
  WAIT_FOR_PROVIDER: true,
  WAIT_FOR_EXTERNAL_CONDITION: true,
  REPAIR_DETERMINISTIC_REQUEST: true,
  REFRESH_PROVIDER_CONFIGURATION: true,
  REBUILD_CONTEXT_PROJECTION: true,
  SWITCH_COMPATIBLE_ROUTE: true,
  RESUME_FROM_DURABLE_ANCHOR: true,
  RECONCILE_COMMITTED_TOOL_RESULT: true,
  RETRY_PRECOMMIT_REQUEST: true,
  RETRY_IDENTICAL_TRANSIENT: true,
};
const decisions = Object.keys(DECISIONS) as (keyof typeof DECISIONS)[];

const brief = (over: Partial<Brief> = {}): Brief => ({
  sessionId: "s-words",
  projectKey: "p1",
  title: "t",
  workspacePath: "/w",
  running: false,
  waiting: false,
  failed: false,
  interrupted: false,
  manuallyStopped: false,
  crashCut: false,
  updatedAt: 1,
  model: "m",
  unreadAt: null,
  goalStatus: null,
  goalObjective: null,
  queue: null,
  failure: undefined,
  ...over,
});

test("T826-W1: every decision and every status has its words in every language", () => {
  const ids = new Set([
    ...decisions.map((decision) => zaicodeRecoveryReasonOf(decision).id),
    zaicodeRecoveryReasonOf("BLOCK_UNSAFE_WHOLE_TURN_REPLAY", true).id,
    ...["userInput", "attempts", "scheduled", "cutoff", "goal", "queue"].map(
      (name) => zaicodeRecoveryReason(name).id,
    ),
    ...Object.values(ZAICODE_RECOVERY_BADGES),
  ]);
  const english = MESSAGES["en-US"];
  const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();
  for (const [locale, catalog] of Object.entries(MESSAGES)) {
    for (const id of ids) {
      const text = catalog[id];
      assert.ok(text?.trim(), `${locale}: ${id}`);
      assert.equal(holes(text!), holes(english[id]!), `${locale}: ${id}`);
      assert.doesNotMatch(text!, /[A-Z]{4,}_[A-Z]/, `${locale}: ${id} shows a code`);
      if (id.includes(".badge.")) assert.ok([...text!].length <= 14, `${locale}: ${id}: ${text}`);
    }
  }
});

test("T826-W2: every state the operator can meet carries its cause", () => {
  const cases: [string, Partial<Brief>, string][] = [
    ["stopped", { manuallyStopped: true }, "stopped"],
    ["waiting for an answer", { waiting: true }, "userInput"],
    ["a goal between turns", { goalStatus: "active", goalObjective: "x" }, "goal"],
    ["a queue with messages", { queue: { itemCount: 3 } as unknown as Brief["queue"] }, "queue"],
    [
      "a turn that had already acted",
      {
        failed: true,
        failure: {
          code: "test_error",
          at: 1,
          commitProvenance: "TOOL_EFFECT_UNKNOWN",
          awaitingToolResultReconciliation: false,
        } as unknown as Brief["failure"],
      },
      "",
    ],
  ];
  for (const [label, over, expected] of cases) {
    const status = getZaicodeRecoveryStatus(brief(over), { now: 100_000 });
    if (status.status === "DONE" || status.status === "RUNNING") continue;
    assert.ok(status.why, `${label}: ${status.status} says nothing`);
    if (expected) assert.equal(status.why!.id, `zaicode.recovery.reason.${expected}`, label);
    assert.ok(MESSAGES["ru-RU"][status.why!.id], label);
  }
  assert.deepEqual(
    getZaicodeRecoveryStatus(brief({ queue: { itemCount: 3 } as unknown as Brief["queue"] }), {
      now: 100_000,
    }).why?.values,
    { count: 3 },
  );
});

test("T826-W5: a refused key is named as one, not as a bad request", () => {
  const refused = (reason: string) =>
    getZaicodeRecoveryStatus(
      brief({
        failed: true,
        failure: {
          code: "ProviderNotConfigured",
          reason,
          retryable: false,
          at: 1,
        } as unknown as Brief["failure"],
      }),
      { now: 100_000 },
    );
  assert.equal(refused("auth_failed").status, "WAITING_AUTHORIZATION");
  assert.equal(refused("auth_failed").why?.id, "zaicode.recovery.reason.authorization");
  assert.notEqual(refused("unknown").status, "WAITING_AUTHORIZATION");
});

test("the recovery view distinguishes an interrupted turn from a confirmed Stop", () => {
  const interrupted = getZaicodeRecoveryStatus(brief({ interrupted: true, crashCut: true }));
  assert.equal(interrupted.status, "INTERRUPTED");
  assert.equal(interrupted.why?.id, "zaicode.connectionPresence.interrupted");
  const legacy = getZaicodeRecoveryStatus(brief({
    interrupted: true,
    manuallyStopped: true,
    interruptionUnconfirmed: true,
  }));
  assert.equal(legacy.status, "INTERRUPTED");
  const stopped = getZaicodeRecoveryStatus(brief({ interrupted: true, manuallyStopped: true }));
  assert.equal(stopped.status, "STOPPED_BY_USER");
});

test("T826-W6: the classifier's own sentences are shown in the operator's language", () => {
  const classifier = readFileSync(
    new URL(
      "../../../apps/zcode-cli/packages/adapters/src/model/failure-classifier.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const sentences = new Set(
    [...classifier.matchAll(/"((?:Model|Provider|TLS|Proxy|Network) [^"]+\.)"/g)].map((m) => m[1]!),
  );
  assert.ok(sentences.size >= 13, `only ${sentences.size} sentences found`);
  for (const sentence of sentences) {
    // A broken provider setup explains itself; the rest is named.
    if (sentence === "Model request configuration is invalid.") continue;
    const id = modelFailureMessageId(sentence);
    assert.ok(id, `no words for: ${sentence}`);
    for (const [locale, catalog] of Object.entries(MESSAGES)) {
      assert.ok(catalog[id]?.trim(), `${locale}: ${id}`);
    }
  }
  assert.equal(modelFailureMessageId("insufficient credits on this key"), null);
});

test("T826-W3: the notice of a refused request speaks the operator's language", async () => {
  await loadLocaleMessages("ru-RU");
  const html = renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "ru-RU" } as never,
      createElement(
        TooltipProvider,
        null,
        createElement(ZaicodeAutoRetryNotice, {
          state: {
            sessionId: null,
            nextAt: null,
            attempts: 0,
            maxAttempts: 3,
            exhausted: false,
            available: true,
            armed: false,
            blockedBy: "invalid-request",
            blockedWhy: zaicodeRecoveryReasonOf("BLOCK_POLICY_REFUSAL"),
            retryNow: () => {},
            stop: () => {},
          },
        }),
      ),
    ),
  );
  assert.ok(html.includes(MESSAGES["ru-RU"]["zaicode.recovery.reason.policy"]!), html);
});

test("T826-W4: no screen prints the English line or the code of a recovery", () => {
  for (const file of [
    "zaicode/ZaicodeAutoRetryNotice.tsx",
    "zaicode/ZaicodeRetryLedgerChip.tsx",
    "workspace-grouped-tasks/task-row.tsx",
  ]) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /recovery(Status)?\??\.reason/, file);
    assert.doesNotMatch(source, /status:\s*recovery\.status/, file);
    assert.doesNotMatch(
      source,
      /\{\s*recoveryStatus\.status\s*\}\s*<|`\$\{recoveryStatus\.status/,
      file,
    );
  }
});
