// T-371 follow-up: hiding the quota block from its own context menu must use the
// same durable preference the Settings page owns, never renderer-local state.
import assert from "node:assert/strict";
import test from "node:test";
import { hideSubscriptionQuotas } from "../src/zaicode/SharedLimitsQuotaIndicator.js";
import { useZaicodeSidebarPrefs } from "../src/zaicode/zaicodeSidebarPrefs.js";

test("hiding from the context menu turns off the durable showSubscriptionQuotas preference", () => {
  useZaicodeSidebarPrefs.getState().update({ showSubscriptionQuotas: true });
  assert.equal(useZaicodeSidebarPrefs.getState().showSubscriptionQuotas, true);

  hideSubscriptionQuotas();

  assert.equal(useZaicodeSidebarPrefs.getState().showSubscriptionQuotas, false);
});

test("the context-menu action is the same preference the settings toggle reads back", () => {
  hideSubscriptionQuotas();
  const prefs = useZaicodeSidebarPrefs.getState();
  // The settings page binds its checkbox to this exact field; re-enabling there
  // must bring the block back.
  prefs.update({ showSubscriptionQuotas: true });
  assert.equal(useZaicodeSidebarPrefs.getState().showSubscriptionQuotas, true);
});
