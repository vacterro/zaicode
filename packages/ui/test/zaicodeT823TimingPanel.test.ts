import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";

test("T823: timing panel displays queued and running separately, and refresh rejects a foreign session", async () => {
  const win = new Window({ url: "http://localhost" });
  const globals = { window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ConversationTimingBreakdown } = await import("../src/v4/ConversationTimingBreakdown.js");
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  let reads = 0;
  const target = { workspacePath: "test", sessionId: "s1" };
  const service = {
    async readSession(options: Record<string, unknown>) {
      assert.equal(options.runtimePolicy, "existing-only");
      assert.equal(options.repairImportedHistory, false);
      const now = Date.now();
      return {
        session: { sessionId: ++reads === 1 ? "s1" : "other", workspace: target },
        messages: [{
          info: { role: "assistant", messageId: "done", time: { created: now - 900_000, completed: now - 10_000 } },
          parts: [{
            type: "tool", tool: "Bash", callId: "d", state: { status: "completed", startedAt: now - 200_000, completedAt: now - 100_000 },
            metadata: { toolTiming: { pendingPersisted: 0.2, queued: 0.4, batchSelected: 1, sourceChecked: 630_001 } },
          }],
        }, {
          info: { role: "assistant", messageId: "m", time: { created: now - 9000 } },
          parts: [
            { type: "tool", tool: "Bash", callId: "b", metadata: { toolInitializedAt: now - 5000, toolWait: "source_check" }, state: { status: "pending" } },
            { type: "tool", tool: "Grep", callId: "g", metadata: { toolInitializedAt: now - 4000 }, state: { status: "pending" } },
            { type: "tool", tool: "Read", callId: "r", state: { status: "running", startedAt: now - 2000 } },
          ],
        }],
      };
    },
  };
  try {
    await React.act(async () => root.render(React.createElement(
      ZCodeIntlProvider, { initialLocale: "en-US" },
      React.createElement(ConversationTimingBreakdown, { service: service as never, target, running: true }),
    )));
    assert.equal(reads, 0);
    const refresh = host.querySelector("button");
    assert.ok(refresh);
    await React.act(async () => refresh.click());
    const panel = host.querySelector('[data-testid="timing-open-tools"]');
    assert.match(panel?.textContent ?? "", /Bash · Queued · checking project files5\.\d s/);
    assert.match(panel?.textContent ?? "", /Grep · Queued · waits for Read4\.\d s/);
    const waits = host.querySelector('[data-testid="timing-tool-waits"]')?.textContent ?? "";
    assert.match(waits, /Checking project files10\.5 min ×1/);
    assert.doesNotMatch(waits, /Planning the batch|_/);
    assert.match(host.textContent, /Tool is running/);
    assert.match(panel?.textContent ?? "", /Read · Running2\.\d s/);
    await React.act(async () => refresh.click());
    assert.equal(reads, 2);
    assert.equal(host.querySelector('[data-testid="timing-open-tools"]'), null);
    assert.match(host.textContent, /unavailable/);
  } finally {
    await React.act(async () => root.unmount());
    win.close();
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
