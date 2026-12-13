import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { friendlyModelName, friendlyModelNames } from "../src/lib/friendlyModelName.js";

/**
 * T-830: "make the model picker compact and friendlier". Nine providers took 570 px: a heading
 * line and a line of raw ids each. One line per provider, and models named as people name them.
 */

test("T830-N1: the operator's own list reads as names", () => {
  for (const [id, name] of [
    ["SAIFREN", "SAIFREN"],
    ["deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
    ["z-ai/glm-5.3-flash", "GLM 5.3 Flash"],
    ["meta/muse-ember-1.1:free", "Muse Ember 1.1 (free)"],
    ["glm-5.3", "GLM 5.3"],
    ["zai-glm-5-3", "GLM 5.3"],
    ["zai-glm-5-3-flash", "GLM 5.3 Flash"],
    ["deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash 1017"],
    ["deepseek/deepseek-v4.1-flash-1017-free", "DeepSeek V4.1 Flash 1017 (free)"],
    ["amazon/ergo-1.0:free", "Ergo 1.0 (free)"],
    ["qwen4", "Qwen4"],
    ["qwen4-dflash2", "Qwen4 Dflash2"],
    ["qwen3:14b", "Qwen3 14B"],
    ["llama3:latest", "Llama3"],
    ["gpt-5.6-luna", "GPT 5.6 Luna"],
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["claude-3-5-sonnet-20241022", "Claude 3.5 Sonnet 20241022"],
    ["o4-mini", "o4 Mini"],
  ] as const)
    assert.equal(friendlyModelName(id), name, id);
});

test("T830-N2: a name written by a person stays as written", () => {
  for (const name of ["Claude Opus 5.5", "GLM-5.3", "my local one", "Qwen3-235B-A22B", ""])
    assert.equal(friendlyModelName(name), name);
  assert.deepEqual(
    friendlyModelNames([
      { id: "deepseek/deepseek-v4.1-flash", given: "night-shift" },
      { id: "deepseek/deepseek-v4.1-flash", given: "deepseek-v4.1-flash" },
      { id: "glm-5.3", given: null },
    ]),
    ["night-shift", "DeepSeek V4.1 Flash", "GLM 5.3"],
  );
});

test("T830-N3: two models never share one name", () => {
  assert.deepEqual(
    friendlyModelNames([{ id: "glm-5-3" }, { id: "glm-5.3" }, { id: "glm-5.3-flash" }]),
    ["glm-5-3", "glm-5.3", "GLM 5.3 Flash"],
  );
});

test("T830-N4: a small provider is one line of shared columns, and its id is in the tooltip", () => {
  const source = readFileSync(new URL("../src/ModelConfigSelect.tsx", import.meta.url), "utf8");
  const row = source.slice(
    source.indexOf("zaicodeGroupAsButtons(group) &&"),
    source.indexOf("if (group.directItems)"),
  );
  assert.match(row, /col-span-2 grid grid-cols-subgrid/);
  assert.match(row, /title=\{decodeCustomModelValue\(item\.value\)\?\.modelName/);
  assert.match(source, /grid-cols-\[fit-content\(12rem\)_minmax\(0,1fr\)\]/);
});
