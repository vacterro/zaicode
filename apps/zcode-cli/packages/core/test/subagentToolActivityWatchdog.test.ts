import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createRootTraceContext,
  createSessionId,
  type SubagentRunRequest,
} from "@zcode/contracts";
import {
  createExploreSubagentPort,
  type ExploreSubagentRuntimeRequest,
} from "../src/subagent/runner.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runRequest(workspaceRoot: string): SubagentRunRequest {
  const sessionId = createSessionId();
  return {
    sessionId,
    turnId: "turn-watchdog" as SubagentRunRequest["turnId"],
    parentToolCallId: "call-watchdog",
    agentType: "Explore",
    description: "slow audit",
    prompt: "Audit the archive.",
    workingDirectory: workspaceRoot,
    workspaceRoot,
    trace: createRootTraceContext({ sessionId }),
  };
}

test(
  "T-774/05: a running tool keeps the subagent alive past the inactivity budget",
  { timeout: 5000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "zcode-subagent-watchdog-"));
    try {
      let captured: ExploreSubagentRuntimeRequest | undefined;
      const port = createExploreSubagentPort({
        inactivityTimeoutMs: 60,
        toolInactivityTimeoutMs: 400,
        outputRootDir: dir,
        emitParentEvent: async () => {},
        runExploreAgent: async (request) => {
          captured = request;
          await request.onSessionReady?.();
          request.reportToolState?.(1);
          return new Promise<never>(() => {});
        },
      });

      const pending = port.run(runRequest(dir));
      const early = await Promise.race([
        pending.then(
          () => "resolved",
          () => "rejected",
        ),
        delay(160).then(() => "pending"),
      ]);
      assert.equal(early, "pending", "the base 60ms inactivity budget must not kill a running tool");

      assert.ok(captured, "the child runtime request was captured");
      captured.reportToolState?.(0);

      await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /inactive for 60ms/);
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
