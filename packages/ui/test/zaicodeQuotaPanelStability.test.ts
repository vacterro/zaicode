// T-582 / T-577 acceptance: the quota panel is a sibling block above the project
// list. A preference change may add or remove it ONCE; a quota refresh must not
// unmount it or insert a placeholder. These cases mount the REAL indicator with
// the real store and drive the real `load()` refresh path.
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { Window } from "happy-dom";

register("./support/imageAssetLoader.mjs", import.meta.url);

type Win = InstanceType<typeof Window>;

function installDom(win: Win): void {
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    CustomEvent: win.CustomEvent,
    customElements: win.customElements,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: win.navigator,
  });
}

const WINDOWS = [
  {
    key: "five_hour",
    label: "5h",
    group: "short",
    remainingPercent: 62,
    available: true,
    resetEpoch: null,
    gatedBy: null,
  },
];

function read(checkedAtEpoch: number) {
  return {
    state: "ok" as const,
    checkedAtEpoch,
    producerVersion: "fixture",
    accounts: [
      {
        providerId: "commandcode",
        providerLabel: "CommandCode",
        name: "Fixture account",
        plan: "pro",
        stableId: "acc-1",
        status: "OK",
        ok: true,
        carried: false,
        error: "",
        carriedNote: "",
        verifiedIdentity: true,
        windows: WINDOWS,
      },
    ],
  };
}

function panel(): Element | undefined {
  return [...document.querySelectorAll("div")].find((element) =>
    (element.textContent ?? "").trimStart().startsWith("Subscription quotas"),
  );
}

test("T-582: a quota refresh keeps the same panel node in place", async () => {
  const win = new Window({ url: "http://localhost" });
  installDom(win);
  let checkedAt = 1_760_000_000;
  (win as unknown as { zcode: unknown }).zcode = {
    getZaicodeSharedLimits: async () => read((checkedAt += 60)),
  };

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { SharedLimitsQuotaIndicator } = await import(
    "../src/zaicode/SharedLimitsQuotaIndicator.js"
  );
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { useZaicodeSharedLimits } = await import("../src/zaicode/sharedLimits.js");

  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host);
  root.render(React.createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, React.createElement(SharedLimitsQuotaIndicator)));
  await new Promise((resolve) => setTimeout(resolve, 30));

  await useZaicodeSharedLimits.getState().load();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const first = panel();
  assert.ok(first, "the panel renders when a snapshot is available");
  assert.equal(
    win.document.body.textContent?.match(/Subscription quotas/g)?.length,
    1,
    "exactly one panel, never two",
  );

  // The operator presses Reload: the store replaces the snapshot object.
  await useZaicodeSharedLimits.getState().load();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = panel();
  assert.equal(second, first, "a refresh must not unmount and remount the panel");
  assert.equal(first?.isConnected, true, "the panel stays in the layout across refresh");

  root.unmount();
  win.happyDOM.cancelAsync();
});

test("T-582: without a LIMISAW-readable snapshot the block renders nothing (no spacer)", async () => {
  const win = new Window({ url: "http://localhost" });
  installDom(win);
  // No bridge: `zaicodeSharedLimitsAvailable()` is false on this platform.
  delete (win as unknown as { zcode?: unknown }).zcode;

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { SharedLimitsQuotaIndicator } = await import(
    "../src/zaicode/SharedLimitsQuotaIndicator.js"
  );
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");

  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host);
  root.render(React.createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, React.createElement(SharedLimitsQuotaIndicator)));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(panel(), undefined, "an unavailable snapshot draws no block at all");
  assert.equal(host.childElementCount, 0, "no wrapper is rendered to reserve spacing");

  root.unmount();
  win.happyDOM.cancelAsync();
});
