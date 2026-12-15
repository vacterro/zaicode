import assert from "node:assert/strict";
import test from "node:test";
import {
  readSaipen0Brief,
  runSaipen0ClaudeHook,
  saipen0HookContext,
} from "../src/zaicode/zaicodeSaipen0Hook.js";

/**
 * The SAIPEN 0.0.1 continuity bridge: `saipen hook claude` payloads and the
 * session brief. The dangerous direction is claiming continuity worked when
 * the adapter failed or printed garbage -- every failure must be `ok: false`.
 */

const PROJECT = "C:\\projects\\p";
const EXE = "C:\\Users\\u\\.saipen0\\bin\\saipen.exe";

test("1. an operator prompt goes through the Claude hook adapter with its own identity", async () => {
  const calls: Array<{ exe: string; args: string[]; cwd: string; stdin: string }> = [];
  const result = await runSaipen0ClaudeHook(
    PROJECT,
    "UserPromptSubmit",
    { sessionId: "sess_1", prompt: "Почини тесты" },
    {
      exe: EXE,
      run: async (exe, args, cwd, stdin) => {
        calls.push({ exe, args, cwd, stdin });
        return JSON.stringify({
          hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "SAIPEN cc: goal ..." },
        });
      },
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    { exe: EXE, args: ["hook", "claude"], cwd: PROJECT, stdin: calls[0]?.stdin ?? "" },
  ]);
  const payload = JSON.parse(calls[0]?.stdin ?? "{}") as Record<string, string>;
  assert.deepEqual(payload, {
    hook_event_name: "UserPromptSubmit",
    cwd: PROJECT,
    session_id: "sess_1",
    prompt: "Почини тесты",
  });
  assert.equal(saipen0HookContext(result.ok ? result.output : null), "SAIPEN cc: goal ...");
});

test("2. silent output is a valid nothing-to-say answer, not a failure", async () => {
  const result = await runSaipen0ClaudeHook(
    PROJECT,
    "Stop",
    { sessionId: "sess_1" },
    { exe: EXE, run: async () => "" },
  );
  assert.equal(result.ok, true);
  assert.equal(result.ok ? result.output : "x", null);
  assert.equal(saipen0HookContext(result.ok ? result.output : null), null);
});

test("3. garbage, a failed run and a missing binary are all explicit failures", async () => {
  const garbage = await runSaipen0ClaudeHook(PROJECT, "SessionStart", {}, {
    exe: EXE,
    run: async () => "not json",
  });
  assert.equal(garbage.ok, false);
  assert.match(garbage.ok ? "" : garbage.reason, /unparsable JSON/);

  const failed = await runSaipen0ClaudeHook(PROJECT, "SessionStart", {}, {
    exe: EXE,
    run: async () => {
      throw new Error("exit 2");
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.ok ? "" : failed.reason, /saipen hook claude failed: exit 2/);

  const missing = await runSaipen0ClaudeHook(PROJECT, "SessionStart", {}, { exe: null });
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.reason, /not found/);
});

test("4. a Stop answer keeps block+reason and exposes a systemMessage as context", async () => {
  const block = await runSaipen0ClaudeHook(PROJECT, "Stop", { sessionId: "s" }, {
    exe: EXE,
    run: async () => JSON.stringify({ decision: "block", reason: "continue: next step is X" }),
  });
  assert.equal(block.ok, true);
  assert.equal(block.ok ? block.output?.decision : "", "block");
  assert.equal(block.ok ? block.output?.reason : "", "continue: next step is X");

  const replaced = await runSaipen0ClaudeHook(PROJECT, "Stop", { sessionId: "s" }, {
    exe: EXE,
    run: async () => JSON.stringify({ systemMessage: "another session replaced the goal" }),
  });
  assert.equal(saipen0HookContext(replaced.ok ? replaced.output : null), "another session replaced the goal");
});

test("5. the session brief comes from `saipen brief`; failures and empty output are explicit", async () => {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const ok = await readSaipen0Brief(PROJECT, {
    exe: EXE,
    run: async (_exe, args, cwd) => {
      calls.push({ args, cwd });
      return "You are an autonomous engineering agent supported by SAIPEN.\nGoal: ...\n";
    },
  });
  assert.equal(ok.ok, true);
  assert.match(ok.ok ? ok.text : "", /autonomous engineering agent/);
  assert.deepEqual(calls, [{ args: ["brief"], cwd: PROJECT }]);

  const empty = await readSaipen0Brief(PROJECT, { exe: EXE, run: async () => "  \n" });
  assert.equal(empty.ok, false);
  assert.match(empty.ok ? "" : empty.reason, /printed nothing/);

  const failed = await readSaipen0Brief(PROJECT, {
    exe: EXE,
    run: async () => {
      throw new Error("no .saipen0 store");
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.ok ? "" : failed.reason, /saipen brief failed: no \.saipen0 store/);

  const missing = await readSaipen0Brief(PROJECT, { exe: null });
  assert.equal(missing.ok, false);
});
