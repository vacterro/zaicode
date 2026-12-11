import assert from "node:assert/strict";
import test from "node:test";
import { evaluateDirectorStop, type DirectorStopInput } from "../src/zaicode/zaicodeDirectorStopConditions.js";

const BASE: DirectorStopInput = {
  cleanPasses: [],
  lastFindingIds: [],
  currentFindingIds: [],
  iteration: 1,
  maxIterations: 5,
  hardWait: false,
  operatorStopped: false,
};

test("explicit operator stop wins over everything", () => {
  assert.equal(evaluateDirectorStop({ ...BASE, hardWait: true, operatorStopped: true }), "OPERATOR_STOPPED");
});

test("SAIPEN hard-wait stops the Director", () => {
  assert.equal(evaluateDirectorStop({ ...BASE, hardWait: true }), "HARD_WAIT");
});

test("two clean passes on the same source identity verify clean", () => {
  assert.equal(
    evaluateDirectorStop({
      ...BASE,
      cleanPasses: [{ sourceIdentity: "head-1" }, { sourceIdentity: "head-1" }],
    }),
    "CLEAN_VERIFIED",
  );
});

test("two clean passes on DIFFERENT source identities do not count", () => {
  assert.equal(
    evaluateDirectorStop({
      ...BASE,
      cleanPasses: [{ sourceIdentity: "head-1" }, { sourceIdentity: "head-2" }],
    }),
    "NONE",
  );
});

test("identical repeated findings trigger NO_PROGRESS", () => {
  assert.equal(
    evaluateDirectorStop({
      ...BASE,
      lastFindingIds: ["f1", "f2"],
      currentFindingIds: ["f1", "f2"],
    }),
    "NO_PROGRESS",
  );
});

test("different findings do not trigger NO_PROGRESS", () => {
  assert.equal(
    evaluateDirectorStop({
      ...BASE,
      lastFindingIds: ["f1"],
      currentFindingIds: ["f2"],
    }),
    "NONE",
  );
});

test("iteration limit stops a bounded run", () => {
  assert.equal(evaluateDirectorStop({ ...BASE, iteration: 5, maxIterations: 5 }), "ITERATION_LIMIT");
});
