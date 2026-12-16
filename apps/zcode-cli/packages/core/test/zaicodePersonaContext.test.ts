import assert from "node:assert/strict";
import test from "node:test";
import { ContextBuilder } from "../src/context/builder.js";

test("ContextBuilder injects persona once via outputStyle, preserves SAIPEN/Harness, and isolates workflow subagents", () => {
  const personaStyle = {
    name: "DED — Esoteric Wisdom",
    prompt: "Ты обладаешь характером взбешённого эзотерического мудреца.",
  };

  const envInfo = {
    workingDirectory: "C:\\project",
    isGitRepository: false,
    platform: "win32",
    osVersion: "Windows 11",
    date: "2026-12-14",
  };

  // Interactive session with persona enabled.
  const builder = new ContextBuilder({
    envInfo,
    outputStyle: personaStyle,
    saipenEnabled: true,
    model: "model-a",
  });
  const first = builder.build();
  const secondAfterCompactionOrModelSwitch = new ContextBuilder({
    envInfo,
    outputStyle: personaStyle,
    saipenEnabled: true,
    model: "model-b",
  }).build();

  for (const res of [first, secondAfterCompactionOrModelSwitch]) {
    const styleSections = res.sections.filter((s) => s.source === "output_style");
    assert.equal(styleSections.length, 1, "exactly one output_style section (zero duplicate injection)");
    assert.ok(styleSections[0]!.content.includes("# Output Style: DED — Esoteric Wisdom"));
    assert.ok(styleSections[0]!.content.includes("## Engineering & Format Boundary"));
    const identity = res.sections.find((s) => s.source === "identity");
    assert.ok(identity?.content.includes("# Harness"), "Harness contract preserved");
  }

  // Disabled persona injects zero output_style section.
  const disabled = new ContextBuilder({ envInfo, saipenEnabled: true }).build();
  assert.equal(disabled.sections.filter((s) => s.source === "output_style").length, 0);

  // Workflow subagent receives its workflowActor identity and NEVER receives conversational persona,
  // even if outputStyle is present on the config.
  const subagent = new ContextBuilder({
    envInfo,
    workflowActor: { id: "reviewer", name: "Reviewer", prompt: "Return strict JSON verdict." },
    outputStyle: personaStyle,
  }).build();
  assert.equal(subagent.sections.filter((s) => s.source === "output_style").length, 0);
});
