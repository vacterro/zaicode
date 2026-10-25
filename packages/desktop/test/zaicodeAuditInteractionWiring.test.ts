import assert from "node:assert/strict";
import test from "node:test";
import {
  IZCodeAgentService,
  IZCodeTaskService,
  ServiceCollection,
  type ZaicodeJobExecutor,
} from "@zcode/services";
import type { IZaicodeAuditInteractionJournal } from "@zcode/services/node";
import type {
  ZaicodeAgentDefinition,
  ZaicodeAuditInteractionRecord,
  ZaicodeJob,
} from "@zcode/shared";
import { createZaicodeJobExecutor } from "../src/host/zaicodeRunDispatch.js";

// T-432: the unit tests beside this one prove the decision and the journal each
// behave. This file proves the ASSEMBLED path the operator actually runs: the
// dispatched executor subscribes the guard, answers the routine question through
// the task service, writes the durable record, and still hands a security
// question to the human. A dropped wiring line there is invisible to both unit
// suites and would put the dialog back in an unattended campaign.

interface SessionEventLike {
  type: string;
  request?: {
    requestId: string;
    questions?: unknown;
  };
}

interface Captured {
  createTaskArgs?: Record<string, unknown>;
  sendPromptArgs?: Record<string, unknown>;
  elicitations: Record<string, unknown>[];
  info: string[];
  warnings: string[];
}

interface JournalCapture {
  records: ZaicodeAuditInteractionRecord[];
  resolved: Set<string>;
}

function makeTaskService(captured: Captured): IZCodeTaskService {
  return {
    createTask: async (params: Record<string, unknown>) => {
      captured.createTaskArgs = params;
      return { taskId: "task-audit", traceId: "trace-audit" };
    },
    sendPrompt: async (params: Record<string, unknown>) => {
      captured.sendPromptArgs = params;
    },
    stopGeneration: async () => {},
    respondElicitation: async (params: Record<string, unknown>) => {
      captured.elicitations.push(params);
      return true;
    },
    onDynamicTaskTerminalOutcome: () => () => ({ dispose: () => {} }),
    onDynamicTaskEvent: () => () => ({ dispose: () => {} }),
    onDynamicWorkspaceEvent: () => () => ({ dispose: () => {} }),
    onDynamicStreamEvent: () => () => ({ dispose: () => {} }),
  } as unknown as IZCodeTaskService;
}

function makeAgentService(emit: {
  push: (handler: (event: SessionEventLike) => void) => void;
}): IZCodeAgentService {
  return {
    onDynamicSessionEvent: () => (handler: (event: SessionEventLike) => void) => {
      emit.push(handler);
      return { dispose: () => {} };
    },
    onDynamicConversationTelemetryFact: () => () => ({ dispose: () => {} }),
  } as unknown as IZCodeAgentService;
}

function makeCollection(taskService: IZCodeTaskService, agentService: IZCodeAgentService): ServiceCollection {
  return {
    getOptional: <T>(service: { channelName: string }): T | undefined => {
      if (service.channelName === "zcode-task") return taskService as unknown as T;
      if (service.channelName === "zcode-agent") return agentService as unknown as T;
      return undefined;
    },
  } as unknown as ServiceCollection;
}

function makeJournal(capture: JournalCapture): IZaicodeAuditInteractionJournal {
  return {
    wasResolved: (interactionId: string) => capture.resolved.has(interactionId),
    record: (entry: ZaicodeAuditInteractionRecord) => {
      capture.records.push(entry);
      capture.resolved.add(entry.interactionId);
    },
    read: () => [...capture.records],
  };
}

function makeJob(overrides: Partial<ZaicodeJob> = {}): ZaicodeJob {
  return {
    id: "job-audit",
    workspaceKey: "ws-key",
    workspacePath: "C:\\zaicode\\ws",
    agentId: "agent-test",
    title: "A3 1/3 Core — project [camp-1#1]",
    instructions: "Audit the core.",
    status: "queued",
    priority: 0,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    attempt: 0,
    runId: "run-1",
    ...overrides,
  } as ZaicodeJob;
}

function makeAgent(): ZaicodeAgentDefinition {
  return {
    id: "zaicode-agent:test",
    name: "Test Agent",
    role: "auditor",
    instructions: "Audit.",
    enabled: true,
    toolPolicy: {},
    backend: "direct",
    createdAt: 0,
    updatedAt: 0,
    modelSelection: { providerId: "glm", modelId: "glm-4.5" },
  } as ZaicodeAgentDefinition;
}

async function runJob(input: {
  job: ZaicodeJob;
  captured: Captured;
  journal: JournalCapture;
}): Promise<{ handlers: ((event: SessionEventLike) => void)[] }> {
  const handlers: ((event: SessionEventLike) => void)[] = [];
  const executor: ZaicodeJobExecutor = createZaicodeJobExecutor({
    resolveServices: () =>
      makeCollection(
        makeTaskService(input.captured),
        makeAgentService({ push: (handler) => handlers.push(handler) }),
      ),
    auditInteractions: makeJournal(input.journal),
    logWarn: (message) => input.captured.warnings.push(message),
    logInfo: (message) => input.captured.info.push(message),
  });
  await executor({ job: input.job, agent: makeAgent() });
  return { handlers };
}

/** The guard answers asynchronously; two macrotasks are enough for the promise chain. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function emitQuestion(
  handlers: readonly ((event: SessionEventLike) => void)[],
  requestId: string,
  question: string,
  optionLabels: string[],
): void {
  for (const handler of handlers) {
    handler({
      type: "userInput.request",
      request: {
        requestId,
        questions: [
          { question, options: optionLabels.map((label) => ({ label, description: "" })) },
        ],
      },
    });
  }
}

function auditJob(): ZaicodeJob {
  return makeJob({
    auditMetadata: { campaignId: "camp-1", waveId: "core", attempt: 1 },
  } as Partial<ZaicodeJob>);
}

test("an audit wave's routine question is answered by the host wiring, not a dialog (T-432)", async () => {
  const captured: Captured = { elicitations: [], info: [], warnings: [] };
  const journal: JournalCapture = { records: [], resolved: new Set() };
  const { handlers } = await runJob({ job: auditJob(), captured, journal });

  // The dispatch-time tool surface is the first line: the auditor never sees the
  // confirmation tool at all, so the question below is what a resumed session or
  // a stale host would still raise.
  const denylist = captured.sendPromptArgs?.toolDenylist as string[] | undefined;
  assert.ok(denylist?.includes("AskUserQuestion"));

  emitQuestion(handlers, "int-1", "Audit core inspection complete. Proceed?", ["Proceed", "Review"]);
  await settle();

  assert.equal(captured.elicitations.length, 1);
  assert.deepEqual(captured.elicitations[0], {
    taskId: "task-audit",
    workspacePath: "C:\\zaicode\\ws",
    requestId: "int-1",
    action: "accept",
    // Empty answers is the runtime's own "no human answered, continue" — not a
    // chosen option and not an approval.
    content: { answers: {} },
  });
  assert.equal(journal.records.length, 1);
  const record = journal.records[0]!;
  assert.equal(record.jobId, "job-audit");
  assert.equal(record.campaignId, "camp-1");
  assert.equal(record.waveId, "core");
  assert.equal(record.classification, "ROUTINE_WORKFLOW_CONFIRMATION");
  assert.equal(record.decisionSource, "workflow_policy");
  assert.equal(record.resolution, "continued_without_human_answer");
  assert.ok(record.nextTransition.length > 0);
  assert.ok(captured.info.some((line) => line.includes("workflow policy")));
  assert.equal(captured.warnings.length, 0);
});

test("a security question from the same audit job keeps its dialog", async () => {
  const captured: Captured = { elicitations: [], info: [], warnings: [] };
  const journal: JournalCapture = { records: [], resolved: new Set() };
  const { handlers } = await runJob({ job: auditJob(), captured, journal });

  emitQuestion(handlers, "int-sec", "Publish the audit to production?", ["Publish", "Cancel"]);
  await settle();

  assert.equal(captured.elicitations.length, 0);
  assert.equal(journal.records.length, 0);
});

test("an ordinary job keeps both its dialog and its full tool surface", async () => {
  const captured: Captured = { elicitations: [], info: [], warnings: [] };
  const journal: JournalCapture = { records: [], resolved: new Set() };
  const { handlers } = await runJob({ job: makeJob(), captured, journal });

  assert.equal(captured.sendPromptArgs?.toolDenylist, undefined);

  emitQuestion(handlers, "int-2", "Audit core inspection complete. Proceed?", ["Proceed", "Review"]);
  await settle();

  assert.equal(captured.elicitations.length, 0);
  assert.equal(journal.records.length, 0);
});

test("an interaction the previous process resolved is not answered a second time", async () => {
  const captured: Captured = { elicitations: [], info: [], warnings: [] };
  const journal: JournalCapture = { records: [], resolved: new Set(["int-replay"]) };
  const { handlers } = await runJob({ job: auditJob(), captured, journal });

  emitQuestion(handlers, "int-replay", "Audit core inspection complete. Proceed?", ["Proceed"]);
  await settle();

  assert.equal(captured.elicitations.length, 0);
  assert.equal(journal.records.length, 0);
});
