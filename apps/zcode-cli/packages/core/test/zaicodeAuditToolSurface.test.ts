import assert from "node:assert/strict";
import test from "node:test";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";

/**
 * The audit-scoped AskUserQuestion ban, proved at the layer that matters.
 *
 * A computed denylist proves nothing on its own: the question is whether the
 * tool reaches the provider's tool table. The registry below is the same
 * `register` surface the runtime uses, so a tool absent here is a tool the model
 * cannot call -- which is the difference between fixing the workflow and hiding
 * a dialog while the runtime still waits for an answer.
 */

function registeredTools(disallowedTools?: readonly string[]): string[] {
  const names: string[] = [];
  registerBuiltInTools(
    {
      register(entry) {
        names.push(entry.metadata.name);
      },
    },
    {
      ...(disallowedTools ? { disallowedTools } : {}),
      // The surface a real dispatch has: skills and agents on, workflow tooling
      // off. The ban must not depend on which optional tools are registered.
      includeSkill: true,
      includeAgent: true,
      includeSendMessage: true,
    },
  );
  return names;
}

test("AskUserQuestion is registered when nothing forbids it", () => {
  // The baseline the comparison depends on: if the tool were absent anyway,
  // the test below would pass for the wrong reason.
  assert.ok(registeredTools().includes("AskUserQuestion"));
});

test("an audit denylist removes AskUserQuestion from the tool table entirely", () => {
  const tools = registeredTools(["AskUserQuestion"]);
  assert.equal(tools.includes("AskUserQuestion"), false);
  // The rest of the audit surface is untouched: this is a subtraction of one
  // conversational tool, not a narrower auditor.
  assert.ok(tools.includes("Read"));
  assert.ok(tools.includes("Grep"));
  assert.ok(tools.includes("Write"), "the auditor must still be able to write its report");
  assert.ok(tools.includes("Bash"), "the auditor may still gather evidence");
});

test("a rule with a parenthesised scope still removes the bare tool", () => {
  // Project permission rules are written as `Tool(specifier)`. The audit ban is
  // a bare name, but the same set is merged with agent policy, so a scoped rule
  // must not silently fail to match the tool itself.
  assert.equal(registeredTools(["AskUserQuestion(*)"]).includes("AskUserQuestion"), false);
});
