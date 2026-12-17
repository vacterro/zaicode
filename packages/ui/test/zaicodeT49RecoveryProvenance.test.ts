import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { ZAICODE_SAIPEN_SWITCH_DEFAULT } from "@zcode/shared";
import { registerZaicodeProjectContinue, type ZaicodeContinueOptions, type ZaicodeProjectContinueHandle } from "../src/zaicode/zaicodeContinue.js";
import { runZaicodeCrashResumeSteps } from "../src/zaicode/zaicodeCrashResume.js";
import { zaicodeRecoveryProvenance } from "../src/zaicode/zaicodeRecoveryProvenance.js";
import { clearZaicodeRetrySafety } from "../src/zaicode/zaicodeRetrySafety.js";
import { useZaicodeSaipenSwitch } from "../src/zaicode/zaicodeSaipenSwitch.js";
import { useZaicodeSessionBriefs } from "../src/zaicode/zaicodeSessionBriefStore.js";

// T49: the goal a recovery takes up again is the runtime's own send. Undeclared, the host
// read it as the operator's fresh /goal and replaced the goal the crash cut.
const scope = { projectKey: "V:/t49", sessionId: "s1", producerId: "zaicode-crash-resume" };
const briefs = useZaicodeSessionBriefs.getState();

afterEach(() => {
  clearZaicodeRetrySafety();
  useZaicodeSaipenSwitch.setState({ state: ZAICODE_SAIPEN_SWITCH_DEFAULT });
  useZaicodeSessionBriefs.setState(briefs, true);
});

async function sentBy(command: { kind: "goal"; objective: string } | { kind: "text"; text: string }) {
  const sends: ZaicodeContinueOptions[] = [];
  const release = registerZaicodeProjectContinue(scope.projectKey, {
    send: async (_session: string, _command: unknown, options?: ZaicodeContinueOptions) => {
      sends.push(options ?? {});
    },
  } as unknown as ZaicodeProjectContinueHandle);
  try {
    const outcome = await runZaicodeCrashResumeSteps([
      { sessionId: scope.sessionId, projectKey: scope.projectKey, workspacePath: scope.projectKey, title: "t", updatedAt: 1000, goalTargetId: "t-A", command },
    ]);
    assert.deepEqual(outcome.failed, []);
  } finally {
    release();
  }
  assert.equal(sends.length, 1);
  return sends[0]!;
}

test("T49: the crash resume declares the goal it takes up as the runtime's own send", async () => {
  const options = await sentBy({ kind: "goal", objective: "ship it" });
  assert.equal(options.idleOnly, true);
  assert.deepEqual(options.inputProvenance, {
    recoveryTargetId: "t-A",
    origin: "agent_runtime",
    source: "background_automation",
    producerId: "zaicode-crash-resume",
    originalUserIntentId: "V:/t49::s1::ship it",
    goalIntentId: "V:/t49::s1::ship it",
  });
});

test("T49: a text continuation stays undeclared, its cc belongs to the project's hooks", async () => {
  assert.equal((await sentBy({ kind: "text", text: "cc" })).inputProvenance, undefined);
});

test("T49: with SAIPEN off a cc goes out as the goal, and that goal is declared", () => {
  useZaicodeSaipenSwitch.setState({ state: { ...ZAICODE_SAIPEN_SWITCH_DEFAULT, byDefault: false } });
  useZaicodeSessionBriefs.setState({
    sessions: [{ sessionId: "s1", projectKey: scope.projectKey, goalObjective: "ship it", goalStatus: "paused" }],
  } as never);
  const declared = zaicodeRecoveryProvenance({ kind: "text", text: "cc" }, scope).inputProvenance;
  assert.equal(declared?.goalIntentId, "V:/t49::s1::ship it");
});

test("T49: the continuous recovery declares its goal too", () => {
  const watch = readFileSync(new URL("../src/zaicode/zaicodeTurnRetryWatch.ts", import.meta.url), "utf8");
  assert.match(watch, /\.send\(current\.sessionId, command, \{[\s\S]{0,400}?\.\.\.zaicodeRecoveryProvenance\(command, /);
});

test("T49: a paused goal goes out as the declared goal, never as a cc that resumes the operator's pause", () => {
  const watch = readFileSync(new URL("../src/zaicode/zaicodeTurnRetryWatch.ts", import.meta.url), "utf8");
  assert.match(
    watch,
    /const command = unfinishedGoal && \(!hasSaipen \|\| current\.goalStatus === "paused"\)\s+\? \{ kind: "goal" as const/,
  );
});
