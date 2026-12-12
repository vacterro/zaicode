import assert from "node:assert/strict";
import { test } from "node:test";
import { HookEventName } from "@zcode/contracts";
import { buildIdentitySection } from "../src/context/sections/identity.js";
import { isSaipenHook, withoutSaipenBlock, withoutSaipenSkills } from "../src/context/saipen-off.js";
import { InMemoryHookRunner } from "../src/hooks/runner.js";
import { updateConfig } from "../src/runtime/methods/config.js";
import { finishActiveTurn } from "../src/runtime/methods/steering.js";

/** T-815: a switched-off session gets no SAIPEN from the prompt, AGENTS.md, skills or hooks. */
const BLOCK = "<!-- SAIPEN:BEGIN -->\nFIRST ACTION: saipen continue\n<!-- SAIPEN:END -->\n";

test("T815-A1: the identity prompt swaps the protocol for the off notice", () => {
  const before = process.env.ZCODE_ZAICODE_MODE;
  process.env.ZCODE_ZAICODE_MODE = "1";
  try {
    const on = buildIdentitySection().content;
    const offPrompt = buildIdentitySection(undefined, false).content;
    assert.match(on, /NEXT EXACT ACTION/);
    assert.match(offPrompt, /SAIPEN is off/);
    assert.doesNotMatch(offPrompt, /NEXT EXACT ACTION/);
    assert.match(offPrompt, /Never stop ZAICODE processes/, "a safety rule is not a SAIPEN rule");
    assert.doesNotMatch(on, /SAIPEN is off/);
  } finally {
    if (before === undefined) delete process.env.ZCODE_ZAICODE_MODE;
    else process.env.ZCODE_ZAICODE_MODE = before;
  }
});

test("T815-A2: only SAIPEN's own block leaves AGENTS.md", () => {
  const content = `# Rules\nkeep me\n${BLOCK}tail\n${BLOCK}`;
  const cleaned = withoutSaipenBlock({ content, sources: [{ content, path: "AGENTS.md" }] } as never);
  assert.equal(cleaned?.content, "# Rules\nkeep me\ntail\n");
  assert.equal(cleaned?.sources?.[0]?.content, "# Rules\nkeep me\ntail\n");
  assert.equal(withoutSaipenBlock(undefined), undefined);
  assert.equal(withoutSaipenBlock({ content: "<!-- SAIPEN:BEGIN --> no end" } as never)?.content, "<!-- SAIPEN:BEGIN --> no end");
});

test("T815-A3: the saipen skill is not offered, others are", () => {
  const outcome = withoutSaipenSkills({ skills: [{ name: "saipen" }, { name: "pdf" }, { name: "saipenless" }] } as never);
  assert.deepEqual(outcome?.skills.map((skill) => skill.name), ["pdf", "saipenless"]);
});

test("T815-A4: SAIPEN hooks stay silent while off and return when on", async () => {
  assert.equal(isSaipenHook({ type: "command", command: "python", args: ["C:/x/saipen-guard.py"] } as never), true);
  assert.equal(isSaipenHook({ type: "command", command: "python C:/x/format.py" } as never), false);

  let saipenOff = true;
  const ran: string[] = [];
  const hook = (name: string, saipen: boolean) => ({
    event: HookEventName.UserPromptSubmit,
    source: name,
    ...(saipen ? { saipen: true } : {}),
    callback: async () => {
      ran.push(name);
      return {};
    },
  });
  const runner = new InMemoryHookRunner({
    isSaipenOff: () => saipenOff,
    hooks: [hook("guard", true), hook("format", false)] as never,
  });
  const run = () =>
    runner.run({
      hookEventName: HookEventName.UserPromptSubmit,
      sessionId: "s",
      traceId: "t",
      turnId: "u",
      cwd: "V:/work",
      mode: "build",
      timestamp: new Date().toISOString(),
      prompt: "cc",
    } as never);
  await run();
  assert.deepEqual(ran, ["format"]);
  saipenOff = false;
  await run();
  assert.deepEqual(ran, ["format", "guard", "format"]);
});

test("T815-A5: a running turn ends under the rules it began with; the next one obeys", () => {
  const turn = { turnId: "t1" };
  const runtime = { config: { saipenEnabled: true }, activeTurn: turn as unknown } as {
    config: { saipenEnabled: boolean };
    activeTurn: unknown;
  };
  updateConfig.call(runtime as never, { saipenEnabled: false } as never);
  assert.equal(runtime.config.saipenEnabled, true, "the stop gate of the running turn still applies");
  // Somebody else's turn object ends nothing.
  finishActiveTurn.call(runtime as never, { turnId: "t0" } as never);
  assert.equal(runtime.config.saipenEnabled, true);
  finishActiveTurn.call(runtime as never, turn as never);
  assert.equal(runtime.config.saipenEnabled, false);

  // Switched off and on again within one turn: the last word wins, nothing is left over.
  runtime.activeTurn = turn;
  updateConfig.call(runtime as never, { saipenEnabled: true } as never);
  updateConfig.call(runtime as never, { saipenEnabled: false } as never);
  finishActiveTurn.call(runtime as never, turn as never);
  assert.equal(runtime.config.saipenEnabled, false);
  updateConfig.call(runtime as never, { saipenEnabled: true } as never);
  assert.equal(runtime.config.saipenEnabled, true);
});
