import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import React from "react";
import { createRoot } from "react-dom/client";
import {
  clearAllZaicodeContinueIncidents,
  clearZaicodeContinueIncidentForSession,
  isZaicodeContinueStepQuarantined,
  recordZaicodeContinueIncident,
} from "../src/zaicode/zaicodeContinueIncidents.js";

const happy = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { value: happy, configurable: true });
Object.defineProperty(globalThis, "document", { value: happy.document, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", { value: happy.HTMLElement, configurable: true });
Object.defineProperty(globalThis, "Element", { value: happy.Element, configurable: true });
Object.defineProperty(globalThis, "Node", { value: happy.Node, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: happy.localStorage, configurable: true });

test("Handoff 31 §4: Auto Continue incident ledger is durable (no 10-min TTL expiry), isolates sibling projects, and clears only on recovery or operator action", () => {
  clearAllZaicodeContinueIncidents();

  const brokenKey = "session:proj-houdini:sess_a2be53e9";
  const healthyKey = "session:proj-other:sess_healthy";
  recordZaicodeContinueIncident({
    stepKey: brokenKey,
    sessionId: "sess_a2be53e9",
    projectKey: "proj-houdini",
    classification: "session_missing",
    operatorAction: "Reconnect or recover persisted session",
    observedUpdatedAt: 1_700_000_000_000,
    recordedAt: Date.now() - 24 * 60 * 60_000, // 24 hours ago: must NOT auto-expire!
  });

  assert.equal(isZaicodeContinueStepQuarantined(brokenKey, 1_700_000_000_000), true, "unchanged missing session stays quarantined even after 24h");
  assert.equal(isZaicodeContinueStepQuarantined(healthyKey, 1_700_000_000_000), false, "sibling healthy project is unaffected");

  // Operator clicks Reconnect on that session -> quarantine clears for that session only.
  clearZaicodeContinueIncidentForSession("sess_a2be53e9");
  assert.equal(isZaicodeContinueStepQuarantined(brokenKey, 1_700_000_000_000), false);

  // Re-record, then verify session recovery (updatedAt advances) releases quarantine automatically.
  recordZaicodeContinueIncident({
    stepKey: brokenKey,
    sessionId: "sess_a2be53e9",
    projectKey: "proj-houdini",
    classification: "session_missing",
    operatorAction: "Reconnect",
    observedUpdatedAt: 1_700_000_000_000,
    recordedAt: Date.now(),
  });
  assert.equal(isZaicodeContinueStepQuarantined(brokenKey, 1_700_000_005_000), false, "verified recovery releases quarantine");
});

test("Handoff 31 §3: SessionSubscriptionErrorPanel renders surviving read-only metadata alongside diagnostics when sessionNotFound", async () => {
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { SessionSubscriptionErrorPanel } = await import("../src/v4/SessionSubscriptionErrorPanel.js");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  root.render(
    React.createElement(
      ZCodeIntlProvider,
      null,
      React.createElement(SessionSubscriptionErrorPanel, {
        error: "Session not found: sess_a2be53e9 (fault.subscribe.sessionNotFound)",
        sessionId: "sess_a2be53e9",
        workspacePath: "V:/Houdini",
        onReconnect: () => {},
        survivingMetadata: {
          title: "Houdini Audit",
          updatedAt: Date.parse("2026-12-05T20:10:00Z"),
          saipenPhase: "BUILD",
          saipenTicket: "T-001",
        },
      }),
    ),
  );

  for (let i = 0; i < 30; i += 1) {
    if (container.querySelector('[data-testid="v4-session-surviving-metadata"]')) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const box = container.querySelector('[data-testid="v4-session-surviving-metadata"]');
  assert.ok(box, "surviving read-only metadata box must render");
  assert.match(box.textContent ?? "", /Houdini Audit/);
  assert.match(box.textContent ?? "", /T-001/);

  root.unmount();
  container.remove();
});
