import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildDirectorConfig,
  directorModelChoiceId,
  directorModelOptions,
  directorSameModel,
  pickDirectorModels,
  rememberedDirectorConfig,
  restoreConfig,
} from "../src/zaicode/director/directorConfig.js";

// T37, operator 2026-12-17: "every time I open the settings the model is reset". The
// composer had saved the model with its reasoning level; the list had no such entry.

const STORED = "openai-3/deepseek/deepseek-v4.1-flash-1214-free$max";
const LISTED = "openai-3/deepseek/deepseek-v4.1-flash-1214-free";
const models = [
  { id: "openai-3/glm-5.3-flash", label: "Router / glm-5.3-flash" },
  { id: LISTED, label: "Router / deepseek" },
];

const projects = [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }];
const form = {
  modelId: STORED, mode: "UNTIL_CLEAN" as const, maxIterations: "3", concurrencyMode: "unlimited" as const, maxConcurrency: "4",
  maxModelCalls: "", unlimitedModelCalls: true, costCeiling: "", projectModels: {}, criteria: { wk: "tests green" },
  onGoalVerifiedComplete: true, onTicketCompleted: false, onExecutorHandback: true,
  fallbackAllowed: false, fallbackModelId: "", customPolicy: true, customPrompt: "be strict",
};
const saved = buildDirectorConfig(projects, form);

test("T37: a model saved with its reasoning level shows as its list entry, and keeps the level", () => {
  const restored = restoreConfig(saved).modelId;
  assert.equal(restored, STORED, "the stored value itself is not rewritten by opening the page");
  assert.equal(directorModelChoiceId(models, restored), LISTED, "pre-fix: no entry matched, the field was blank");
  assert.deepEqual(directorModelOptions(models, restored), models, "no duplicate entry");
});

test("T37: a stored model the list does not offer stays visible instead of a blank field", () => {
  assert.equal(directorModelChoiceId(models, "gone/model$high"), "gone/model$high");
  assert.deepEqual(directorModelOptions(models, "gone/model$high").at(-1), { id: "gone/model$high", label: "gone/model$high" });
  assert.deepEqual(directorModelOptions([], STORED), [{ id: STORED, label: STORED }], "also while the list is loading");
  assert.equal(directorModelChoiceId(models, "not a model"), "not a model");
  assert.equal(directorModelChoiceId(models, ""), "");
  assert.deepEqual(directorModelOptions(models, ""), models);
});

test("T37: remembering a pick changes the models and nothing else in the saved policy", () => {
  // What else the form holds is not saved by a pick: only Start and Save do that.
  const unsaved = { ...form, customPrompt: "half-typed", maxConcurrency: "", criteria: {} };
  const next = rememberedDirectorConfig(saved, [], {
    ...unsaved, modelId: models[0]!.id, projectModels: { wk: LISTED, other: "" }, fallbackAllowed: true, fallbackModelId: LISTED,
  })!;
  assert.equal(next.modelId, models[0]!.id);
  assert.deepEqual(next.modelPolicy, {
    ...saved.modelPolicy, projectModelIds: { wk: LISTED }, fallback: { mode: "fallback", modelId: LISTED },
  });
  assert.deepEqual({ ...next, modelId: saved.modelId, modelPolicy: saved.modelPolicy }, saved);
  const off = rememberedDirectorConfig(next, [], { ...unsaved, modelId: "", fallbackAllowed: true })!;
  assert.equal(off.modelId, null);
  assert.deepEqual(off.modelPolicy.fallback, { mode: "fail_closed", modelId: null });
});

test("T37: the first pick ever saves the form as the policy, once the form is valid", () => {
  assert.deepEqual(rememberedDirectorConfig(null, projects, form), saved);
  assert.equal(rememberedDirectorConfig(undefined, projects, { ...form, customPrompt: "" }), null);
});

test("T37: every model field of the page saves on pick and reads through the list entry", () => {
  const read = (name: string) => readFileSync(join(import.meta.dirname, "../src/zaicode/director", name), "utf8");
  const page = read("ZaicodeAIDirectorPage.tsx");
  assert.equal([...page.matchAll(/<DirectorModelSelect\b/g)].length, 3, "Director, fallback and per-project model");
  assert.equal([...page.matchAll(/onPick=\{\(id\) => void rememberModels\(/g)].length, 3);
  assert.match(page, /checked=\{fallbackAllowed\} onChange=\{\(event\) => void rememberModels\(/);
  assert.match(read("DirectorModelSelect.tsx"), /value=\{directorModelChoiceId\(props\.models, props\.value\)\}/);
});

test("T37: picking the fallback as the primary model drops the fallback", () => {
  const current = { modelId: models[0]!.id, projectModels: {}, fallbackAllowed: true, fallbackModelId: LISTED };
  assert.deepEqual(pickDirectorModels(models, current, { modelId: STORED }), { ...current, modelId: STORED, fallbackModelId: "" },
    "pre-fix: the saved policy fell back to the primary model itself");
  assert.deepEqual(pickDirectorModels(models, current, { fallbackModelId: models[0]!.id }).fallbackModelId, "");
  assert.deepEqual(pickDirectorModels(models, current, { modelId: "other/model" }), { ...current, modelId: "other/model" });
});

test("T37: the same model with and without its reasoning level is the default", () => {
  assert.equal(directorSameModel(models, STORED, STORED), true, "pre-fix: a stored default with its level never matched");
  assert.equal(directorSameModel(models, LISTED, STORED), true);
  assert.equal(directorSameModel(models, models[0]!.id, STORED), false);
  assert.equal(directorSameModel(models, "", ""), false, "no model is no default");
});

test("T37: model picks are saved one after another, in the order they were made", () => {
  const page = readFileSync(join(import.meta.dirname, "../src/zaicode/director/ZaicodeAIDirectorPage.tsx"), "utf8");
  assert.match(page, /modelSaves\.current = modelSaves\.current\.catch\(\(\) => \{\}\)\.then\(\(\) => updateSettings\(/);
  assert.match(page, /const sameAsDefault = directorSameModel\(models, modelId, defaultModelId\);/);
});
