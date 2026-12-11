import assert from "node:assert/strict";
import test from "node:test";

// T-582 acceptance without the packaged app: the Subscription-quotas visibility
// flag is a durable, per-machine sidebar preference. These cases drive the REAL
// prefs store and the REAL profile-bundle codec, with a fresh module instance for
// every "app start" so persistence is read from storage, not from memory.
//
// The running-build activation step stays an operator acceptance item: a green
// preference store is not proof that an installed executable carries the build.

const STORAGE_KEY = "zaicode-sidebar-prefs-v1";
const raw = new Map<string, string>();
const storage = {
  getItem: (key: string) => raw.get(key) ?? null,
  setItem: (key: string, value: string) => void raw.set(key, value),
  removeItem: (key: string) => void raw.delete(key),
  clear: () => raw.clear(),
  key: (index: number) => [...raw.keys()][index] ?? null,
  get length() {
    return raw.size;
  },
};
(globalThis as { localStorage?: unknown }).localStorage = storage;

type Prefs = typeof import("../src/zaicode/zaicodeSidebarPrefs.js");
type Bundles = typeof import("../src/zaicode/zaicodeProfileBundles.js");

let restart = 0;
function startApp(): Promise<Prefs> {
  restart += 1;
  return import(`../src/zaicode/zaicodeSidebarPrefs.js?quota=${restart}`) as Promise<Prefs>;
}

function stored(): Record<string, unknown> {
  const value = raw.get(STORAGE_KEY);
  return value ? (JSON.parse(value) as Record<string, unknown>) : {};
}

test("T-582: a pre-flag profile migrates to the visible default, other prefs untouched", async () => {
  raw.clear();
  // What a T-582-era profile actually holds: every older field, no new flag.
  raw.set(STORAGE_KEY, JSON.stringify({ compact: true, textSize: 14, showSlotCounts: false }));

  const app = await startApp();
  const prefs = app.useZaicodeSidebarPrefs.getState();
  assert.equal(prefs.showSubscriptionQuotas, true, "existing users keep the panel visible");
  assert.equal(prefs.compact, true, "migration must not reset unrelated prefs");
  assert.equal(prefs.textSize, 14);
  assert.equal(prefs.showSlotCounts, false);
});

test("T-582: disabling hides the panel and survives an app restart", async () => {
  raw.clear();
  const first = await startApp();
  first.useZaicodeSidebarPrefs.getState().update({ showSubscriptionQuotas: false });
  assert.equal(stored().showSubscriptionQuotas, false, "the whole-key save carries the flag");

  const restarted = await startApp();
  assert.equal(
    restarted.useZaicodeSidebarPrefs.getState().showSubscriptionQuotas,
    false,
    "a restart must not re-show a panel the operator hid",
  );

  restarted.useZaicodeSidebarPrefs.getState().update({ showSubscriptionQuotas: true });
  const reopened = await startApp();
  assert.equal(
    reopened.useZaicodeSidebarPrefs.getState().showSubscriptionQuotas,
    true,
    "re-enabling restores the panel and persists",
  );
});

test("T-582: a project profile carries the flag instead of resetting it", async () => {
  raw.clear();
  const bundles = (await import("../src/zaicode/zaicodeProfileBundles.js?quota=1")) as Bundles;
  const app = await startApp();
  app.useZaicodeSidebarPrefs.getState().update({ showSubscriptionQuotas: false });
  const bundle = bundles.captureZaicodeProfileBundle(storage);
  assert.match(bundle.values[STORAGE_KEY] ?? "", /"showSubscriptionQuotas":false/);

  // Switching profiles replaces the whole key, so the hidden state travels with
  // the profile; nothing re-normalizes it back to visible.
  raw.clear();
  bundles.applyZaicodeProfileBundle(storage, bundle);
  const switched = await startApp();
  assert.equal(switched.useZaicodeSidebarPrefs.getState().showSubscriptionQuotas, false);

  // And a fresh install with no stored key still gets the documented default.
  raw.clear();
  const fresh = await startApp();
  assert.equal(fresh.useZaicodeSidebarPrefs.getState().showSubscriptionQuotas, true);
});
