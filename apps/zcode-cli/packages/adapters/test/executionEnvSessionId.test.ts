import assert from "node:assert/strict";
import test from "node:test";
import { buildExecutionEnv } from "../src/exec/execution-command.js";

/**
 * Handoff XXVIII point B: an agent's own Bash/tool child processes carry the
 * same `CLAUDE_CODE_SESSION_ID` the hooks receive as `session_id`
 * (request.trace.sessionId). Without it a `saipen task start` records no owner.
 */
test("CLAUDE_CODE_SESSION_ID is the session the tool call belongs to", () => {
  const env = buildExecutionEnv(undefined, { processEnv: {}, platform: "win32", sessionId: "sess_abc" });
  assert.equal(env.CLAUDE_CODE_SESSION_ID, "sess_abc");
  const none = buildExecutionEnv(undefined, { processEnv: {}, platform: "win32" });
  assert.equal(none.CLAUDE_CODE_SESSION_ID, undefined);
});

test("the request's env overlay wins over the session id", () => {
  const env = buildExecutionEnv(
    { set: { CLAUDE_CODE_SESSION_ID: "overlay-id" } },
    { processEnv: {}, platform: "win32", sessionId: "sess_abc" },
  );
  assert.equal(env.CLAUDE_CODE_SESSION_ID, "overlay-id");
});

test("an inherited CLAUDE_CODE_SESSION_ID is replaced by this session's id", () => {
  const env = buildExecutionEnv(undefined, {
    processEnv: { CLAUDE_CODE_SESSION_ID: "stale-session" },
    platform: "win32",
    sessionId: "sess_abc",
  });
  assert.equal(env.CLAUDE_CODE_SESSION_ID, "sess_abc");
});
