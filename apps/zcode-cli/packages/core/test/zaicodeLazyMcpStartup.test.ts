import assert from "node:assert/strict";
import test from "node:test";
import { createRootTraceContext, createSessionId, InMemorySessionEventStore, type McpPort } from "@zcode/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

test("passive runtime and skill reads leave configured MCP servers cold", async () => {
  const sessionId = createSessionId("sess_lazy_mcp");
  const trace = createRootTraceContext({ sessionId });
  let connects = 0;
  const runtime = new AgentRuntime(sessionId, {
    mcp: { servers: { fixture: { type: "stdio", command: "fixture" } } },
  } as never, {
    eventStore: new InMemorySessionEventStore(),
    mcpPort: {
      async connectConfiguredServers() {
        connects++;
        return { statuses: {}, tools: [] };
      },
    } as McpPort,
  } as never);
  assert.equal(connects, 0);
  await runtime.getSkillCatalog(trace);
  assert.equal(connects, 0);
  const execution = runtime as unknown as AgentRuntimeInternal;
  await execution.initializeMcp(trace);
  await execution.initializeMcp(trace);
  assert.equal(connects, 1);
});
