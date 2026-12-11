import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveZaicodeTaskRowMiddleClick } from "../src/zaicode/zaicodeTaskRowMiddleClick.js";

/**
 * T-669: middle-click on a task row must delete (behind one confirmation), not
 * archive forever, and must stay inert in every case where a click is not the
 * operator's intent.
 */

const READY = {
  productMode: true,
  button: 1,
  actionsDisabled: false,
  hasPendingInteraction: false,
  isRenaming: false,
  canDelete: true,
};

test("T-669: a middle-click with a task service resolves to delete", () => {
  assert.equal(resolveZaicodeTaskRowMiddleClick(READY), "delete");
});

test("T-669: without a delete capability the old archive path is kept, not silently dropped", () => {
  assert.equal(resolveZaicodeTaskRowMiddleClick({ ...READY, canDelete: false }), "archive");
});

test("T-669: anything that is not an intentional row click stays inert", () => {
  assert.equal(resolveZaicodeTaskRowMiddleClick({ ...READY, button: 0 }), "ignore", "left click selects");
  assert.equal(resolveZaicodeTaskRowMiddleClick({ ...READY, button: 2 }), "ignore", "right click opens the menu");
  assert.equal(resolveZaicodeTaskRowMiddleClick({ ...READY, productMode: false }), "ignore");
  assert.equal(resolveZaicodeTaskRowMiddleClick({ ...READY, actionsDisabled: true }), "ignore");
  assert.equal(resolveZaicodeTaskRowMiddleClick({ ...READY, hasPendingInteraction: true }), "ignore");
  assert.equal(resolveZaicodeTaskRowMiddleClick({ ...READY, isRenaming: true }), "ignore");
});
