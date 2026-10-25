import assert from "node:assert/strict";
import test from "node:test";
import type { Event } from "@zcode/rpc";
import {
  decideZaicodeAuditInteraction,
  readAuditInteractionQuestions,
  watchAuditInteractions,
  type ZaicodeAuditInteractionRecord,
} from "../src/host/zaicodeAuditInteractionGuard.js";

/**
 * The host-side guard, tested against the exact 2026-10-24 transcript.
 *
 * This is the layer that decides whether a dialog is even offered. The three
 * guarantees, separately:
 *   - a routine audit question is answered by policy, with no dialog at all;
 *   - a security or scope question goes to the operator unchanged;
 *   - a non-audit job is never touched, whatever it asks.
 */

const AUDIT = { campaignId: "caccaeef-024f-4e34-924a-bbc24b25bed7", waveId: "core", attempt: 1 };

/** The exact second attempt from the real session. */
const SCREENSHOT_QUESTIONS = [
  {
    question: "Audit core inspection complete. Proceed?",
    header: "Complete",
    multiSelect: false,
    options: [
      { label: "Proceed", description: "Finish audit and output report" },
      { label: "Review", description: "Review findings again" },
    ],
  },
];

function emitter() {
  const listeners = new Set<(event: unknown) => void>();
  const subscribe = (_params: unknown) => (listener: (event: unknown) => void) => {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  };
  return {
    subscribe,
    fire: (event: unknown) => {
      for (const listener of listeners) listener(event);
    },
    get count() {
      return listeners.size;
    },
  };
}

function userInputRequest(requestId: string, questions: unknown) {
  return {
    type: "userInput.request" as const,
    request: {
      requestId,
      sessionId: "sess-test",
      toolName: "AskUserQuestion",
      questions,
    },
  };
}

test("the guard resolves the screenshot question without a dialog and records why", async () => {
  const bus = emitter();
  const answered: { requestId: string; action: string; content: unknown }[] = [];
  const records: ZaicodeAuditInteractionRecord[] = [];

  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async (params) => {
        answered.push({ requestId: params.requestId, action: params.action, content: params.content });
        return true;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
    onResolved: (record) => records.push(record),
    now: () => Date.parse("2026-10-25T00:00:00.000Z"),
  });

  bus.fire(userInputRequest("perm_1", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(answered.length, 1, "the question is answered by policy, not offered to a human");
  // Silence, not an option: option 1 ("Proceed") must never be selected for the
  // model, because that would forge a human answer.
  assert.equal(answered[0]?.action, "accept");
  assert.deepEqual(answered[0]?.content, { answers: {} });

  assert.equal(records.length, 1);
  const record = records[0]!;
  assert.equal(record.interactionId, "perm_1");
  assert.equal(record.jobId, "zaicode-job:abc");
  assert.equal(record.campaignId, AUDIT.campaignId);
  assert.equal(record.waveId, "core");
  assert.equal(record.classification, "ROUTINE_WORKFLOW_CONFIRMATION");
  assert.equal(record.decisionSource, "workflow_policy");
  assert.equal(record.resolution, "continued_without_human_answer");
  assert.equal(record.timestamp, "2026-10-25T00:00:00.000Z");
  assert.equal(record.nextTransition, "await the wave artifact");
  disposable.dispose();
});

test("a repeated announcement of the same interaction is answered once", async () => {
  // The runtime re-announces the same requestId when it loses the protocol id.
  // Answering twice would push two resolutions for one interaction.
  const bus = emitter();
  let answers = 0;
  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async () => {
        answers += 1;
        return true;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
  });

  bus.fire(userInputRequest("perm_1", SCREENSHOT_QUESTIONS));
  bus.fire(userInputRequest("perm_1", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(answers, 1);
  disposable.dispose();
});

test("an interaction resolved by the previous process is not resolved again after a restart", async () => {
  // P1-09. A cold restart builds a new guard with no memory, and the runtime
  // replays the question the earlier process already answered. Answering it a
  // second time would push a resolution for an interaction nobody is waiting
  // on, and would report a decision that had already been taken.
  const bus = emitter();
  let answers = 0;
  const records: ZaicodeAuditInteractionRecord[] = [];
  const durable = new Set(["perm_1"]);

  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async () => {
        answers += 1;
        return true;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
    wasResolvedBefore: (id) => durable.has(id),
    onResolved: (record) => records.push(record),
  });

  bus.fire(userInputRequest("perm_1", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(answers, 0, "a question the journal already holds is not answered twice");
  assert.deepEqual(records, [], "and no second decision is recorded");

  // A genuinely new interaction is still resolved normally in that same run.
  bus.fire(userInputRequest("perm_2", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answers, 1);
  assert.equal(records.length, 1);
  disposable.dispose();
});

test("a security question in an audit job is left to the operator", async () => {
  const bus = emitter();
  let answers = 0;
  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async () => {
        answers += 1;
        return true;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
  });

  bus.fire(
    userInputRequest("perm_2", [
      { question: "Proceed and deploy to production?", options: [{ label: "Proceed" }, { label: "Cancel" }] },
    ]),
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(answers, 0, "a security authorization still waits for a human");
  disposable.dispose();
});

test("an ordinary session's question is never resolved by the audit policy", async () => {
  const bus = emitter();
  let answers = 0;
  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async () => {
        answers += 1;
        return true;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: null,
    jobId: "zaicode-job:not-audit",
    nextTransition: "none",
  });

  bus.fire(userInputRequest("perm_3", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(answers, 0, "TEST-08: ordinary interactive chat keeps its dialogs");
  disposable.dispose();
});

test("one unresolvable question in a multi-question request keeps the whole request", () => {
  // Partial auto-answering would bury a real decision inside routine ones.
  const decision = decideZaicodeAuditInteraction({
    auditMetadata: AUDIT,
    questions: [
      { question: "Audit core inspection complete. Proceed?", optionLabels: ["Proceed", "Review"] },
      { question: "Continue with this API key?", optionLabels: ["Continue", "Stop"] },
    ],
  });
  assert.equal(decision?.resolve, false);
  assert.equal(decision?.classification, "SECURITY_AUTHORIZATION");
});

test("questions the guard cannot parse are not treated as routine", () => {
  // Fail closed: an unreadable shape must not become a silent continue.
  assert.deepEqual(readAuditInteractionQuestions(undefined), []);
  assert.deepEqual(readAuditInteractionQuestions([{ options: [] }]), []);
  assert.deepEqual(readAuditInteractionQuestions([{ question: "Proceed?" }]), [
    { question: "Proceed?", optionLabels: [] },
  ]);
  assert.deepEqual(readAuditInteractionQuestions([{ question: "Proceed?", options: [{}] }]), []);
  assert.equal(
    decideZaicodeAuditInteraction({ auditMetadata: AUDIT, questions: [] }),
    null,
  );
});

test("a failed delivery is retried on the next announcement, not swallowed", async () => {
  const bus = emitter();
  let attempts = 0;
  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transport down");
        return true;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
  });

  bus.fire(userInputRequest("perm_4", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setTimeout(resolve, 10));
  bus.fire(userInputRequest("perm_4", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(attempts, 2, "a transport failure must not orphan the job");
  disposable.dispose();
});

test("a delivery the runtime does not accept is retried and never recorded", async () => {
  // `respondElicitation` resolves a boolean. `false` means the runtime did not
  // take the answer, so the question is still open: a record written here would
  // claim a continuation that never happened, and the replay check would then
  // suppress the retry that could still resolve it.
  const bus = emitter();
  const records: ZaicodeAuditInteractionRecord[] = [];
  let attempts = 0;
  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async () => {
        attempts += 1;
        return attempts > 1;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
    onResolved: (record) => records.push(record),
  });

  bus.fire(userInputRequest("perm_6", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(records.length, 0, "a refused delivery is not a resolution");

  bus.fire(userInputRequest("perm_6", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(attempts, 2, "a refused delivery must be retried on the next announcement");
  assert.equal(records.length, 1, "the accepted delivery is what gets recorded");
  disposable.dispose();
});

test("disposing the guard stops all resolution", async () => {
  const bus = emitter();
  let answers = 0;
  const disposable = watchAuditInteractions({
    agentService: { onDynamicSessionEvent: bus.subscribe as never },
    taskService: {
      respondElicitation: async () => {
        answers += 1;
        return true;
      },
    },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
  });
  disposable.dispose();
  bus.fire(userInputRequest("perm_5", SCREENSHOT_QUESTIONS));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answers, 0);
});

test("the guard tolerates a runtime that does not emit user input events", () => {
  // per-run enrichment must never break dispatch
  const disposable = watchAuditInteractions({
    agentService: {
      onDynamicSessionEvent: ((_params: unknown) => (_listener: unknown): Event<never> => {
        throw new Error("subscription unavailable");
      }) as never,
    },
    taskService: { respondElicitation: async () => true },
    workspace: { workspacePath: "/repo" },
    sessionId: "sess-test",
    auditMetadata: AUDIT,
    jobId: "zaicode-job:abc",
    nextTransition: "await the wave artifact",
  });
  // In production the caller wraps this in try/catch; here we simply prove the
  // signature returns a disposable so the caller can always dispose.
  assert.equal(typeof disposable.dispose, "function");
});
