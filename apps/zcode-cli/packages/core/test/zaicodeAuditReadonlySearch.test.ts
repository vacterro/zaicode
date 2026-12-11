import assert from "node:assert/strict";
import test from "node:test";
import { PermissionService } from "../src/permission/service.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { isRuntimeReadOnlyBashCommand } from "../src/tool/handlers/bash-semantics.js";

const context = {
  workingDirectory: process.cwd(),
  workspaceRoot: process.cwd(),
  runtimeScope: "main" as const,
};

function planDecision(command: string) {
  const capability = bashToolEntry.resolvePermissionCapability?.({ command }, context);
  const decision = new PermissionService().checkPermission(
    {
      toolName: "Bash",
      input: { command },
      mode: "plan",
      workingDirectory: context.workingDirectory,
      riskLevel: "low",
    },
    capability,
  );
  return decision;
}

test("A1 audit read-only search flags stay in plan mode", () => {
  const commands = [
    "rg -n foo .",
    "grep -rn foo .",
    "rg --vimgrep foo",
    "rg -n --no-heading -g '*.ts' foo",
    "rg -n --stats foo .",
    "rg --text -a foo",
    "rg --encoding utf-8 --no-config foo",
  ];
  for (const command of commands) {
    assert.equal(isRuntimeReadOnlyBashCommand(command, context), true, command);
    const decision = planDecision(command);
    assert.equal(decision.decision, "allow", command);
    assert.equal(decision.ruleId, "mode.plan.readOnly", command);
  }
});

test("A2 write-capable or unknown flags remain denied in plan mode", () => {
  const commands = [
    "rg --exec rm foo",
    "grep --exec rm foo",
    "rg --unknown-option foo",
    "grep -n foo file > out.txt",
    "grep -n foo file && npm test",
    "grep -n foo file | xargs rm",
  ];
  for (const command of commands) {
    assert.equal(isRuntimeReadOnlyBashCommand(command, context), false, command);
    const decision = planDecision(command);
    assert.equal(decision.decision, "deny", command);
    assert.equal(decision.ruleId, "mode.plan.nonReadOnly", command);
  }
});
