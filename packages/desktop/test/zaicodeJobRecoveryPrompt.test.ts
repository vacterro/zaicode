import assert from "node:assert/strict";
import test from "node:test";
import { IModelSelectionService, IZCodeTaskService, type ServiceCollection } from "@zcode/services";
import type { ZaicodeAgentDefinition, ZaicodeJob, ZaicodeJobRecovery } from "@zcode/shared";
import { zaicodeJobRecoverySection } from "../src/host/zaicodeJobRecoveryPrompt.js";
import { createZaicodeJobExecutor } from "../src/host/zaicodeRunDispatch.js";

const failure = (attempt: number, strategy: "resume" | "evidence" | "fresh") => ({
  runId: `run-${attempt}`, attempt, at: attempt, kind: "crash" as const,
  signature: "worker_crashed", error: "worker_crashed: exit 3", strategy,
});

const ladder = (strategy: "resume" | "evidence" | "fresh", count: number): ZaicodeJobRecovery => ({
  stall: count, external: 0, strategy,
  failures: Array.from({ length: count }, (_, index) => failure(index + 1, index === 0 ? "resume" : strategy)),
});

test("T52: a plain resume after one stop is told nothing extra", () => {
  assert.equal(zaicodeJobRecoverySection(undefined, true), null);
  assert.equal(zaicodeJobRecoverySection(ladder("resume", 1), false), null);
});

test("T52: the evidence strategy tells the same session what failed and to change approach", () => {
  const text = zaicodeJobRecoverySection(ladder("evidence", 2), false)!;
  assert.match(text, /stopped 2 time\(s\) in a row without verified progress/);
  assert.match(text, /- run 1 \(crash, resume\): worker_crashed: exit 3/);
  assert.match(text, /Do not repeat the approach/);
});

test("T52: a fresh worker gets the failures and is told to diagnose independently", () => {
  const text = zaicodeJobRecoverySection(ladder("fresh", 3), true)!;
  assert.match(text, /new session/);
  assert.match(text, /Do not trust what earlier runs claimed/);
  assert.match(text, /- run 3 \(crash, fresh\)/);
});

function services(captured: { content?: unknown }): ServiceCollection {
  const taskService = {
    createTask: async () => ({ taskId: "task", traceId: "trace" }),
    sendPrompt: async (params: Record<string, unknown>) => { captured.content = params.content; },
    stopGeneration: async () => {},
    onDynamicTaskTerminalOutcome: () => () => ({ dispose: () => {} }),
  } as unknown as IZCodeTaskService;
  const providers = [{
    providerId: "sr", config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } },
    models: [{ modelId: "deepseek/deepseek-v4.1-flash-1214-free", config: { properties: { supportsToolCall: true }, optionSpecs: { reasoningLevel: { values: [] } } } }],
  }];
  const selection = { getView: async () => ({ revision: 1, providers }) };
  const name = (service: unknown) => (service as { channelName: string }).channelName;
  return {
    getOptional: <T>(service: { channelName: string }): T | undefined => {
      if (service.channelName === name(IZCodeTaskService)) return taskService as unknown as T;
      if (service.channelName === name(IModelSelectionService)) return selection as unknown as T;
      return undefined;
    },
  } as unknown as ServiceCollection;
}

test("T52: the fresh-worker run of a failing job carries its failures in the prompt", async () => {
  const captured: { content?: unknown } = {};
  const run = createZaicodeJobExecutor({ resolveServices: () => services(captured), logWarn: () => {} });
  const job = {
    id: "job", workspaceKey: "ws", workspacePath: "C:\\ws", agentId: "a", title: "Fix the parser",
    instructions: "Fix the parser.", status: "queued", priority: 0, sortOrder: 0, createdAt: 0, updatedAt: 0,
    attempt: 4, runId: "run-4", recovery: ladder("fresh", 3),
  } as ZaicodeJob;
  const agent = {
    id: "zaicode-agent:auto", name: "Autopilot", role: "implementer", instructions: "Work.", enabled: true,
    toolPolicy: {}, backend: "direct", createdAt: 0, updatedAt: 0,
  } as unknown as ZaicodeAgentDefinition;
  await run({ job, agent, recovering: true });
  const content = String(captured.content);
  assert.match(content, /Fix the parser\./);
  assert.match(content, /Do not trust what earlier runs claimed/);
  assert.ok(content.indexOf("Fix the parser.") < content.indexOf("Recorded failures"));
});
