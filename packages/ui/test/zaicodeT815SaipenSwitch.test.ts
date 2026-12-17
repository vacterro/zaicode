import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import {
  applyZaicodeSaipenSwitchChange,
  isZaicodeSaipenOn,
  ZAICODE_SAIPEN_SWITCH_DEFAULT,
  type ZaicodeSaipenSwitch,
} from "@zcode/shared";
import { zaicodeProjectContinueHandle, registerZaicodeProjectContinue } from "../src/zaicode/zaicodeContinueRegistry.js";
import {
  connectZaicodeSaipenSwitch,
  useZaicodeSaipenSwitch,
  zaicodeCommandForSaipenSwitch,
  zaicodeSaipenTurnOffChanges,
  zaicodeSaipenTurnOnChange,
} from "../src/zaicode/zaicodeSaipenSwitch.js";

/** T-815: a window follows the switch, and `cc` never reaches a session without SAIPEN. */
afterEach(() => useZaicodeSaipenSwitch.setState({ state: ZAICODE_SAIPEN_SWITCH_DEFAULT }));

test("T815-U1: cc becomes continue only where SAIPEN is off", () => {
  const scope = { workspaceKey: "C:/a", sessionId: "s1" };
  const cc = { kind: "text", text: "cc" } as const;
  const goal = { kind: "goal", objective: "cc all" } as const;
  assert.equal(zaicodeCommandForSaipenSwitch(cc, scope), cc);
  useZaicodeSaipenSwitch.setState({ state: { byDefault: true, projects: {}, sessions: { s1: false } } });
  assert.deepEqual(zaicodeCommandForSaipenSwitch(cc, scope), { kind: "text", text: "continue" });
  assert.deepEqual(zaicodeCommandForSaipenSwitch(goal, scope), { kind: "text", text: "continue" });
  const own = { kind: "goal", objective: "ship the parser" } as const;
  assert.equal(zaicodeCommandForSaipenSwitch(own, scope), own, "the operator's own goal is not touched");
  assert.equal(zaicodeCommandForSaipenSwitch(cc, { ...scope, sessionId: "s2" }), cc);
});

test("T815-U2: every registered continue passes the switch", async () => {
  const sent: unknown[] = [];
  const unregister = registerZaicodeProjectContinue("C:/a", {
    send: async (sessionId: string, command: unknown) => void sent.push([sessionId, command]),
  } as never);
  try {
    useZaicodeSaipenSwitch.setState({ state: { byDefault: true, projects: { "c:/a": false }, sessions: {} } });
    await zaicodeProjectContinueHandle("C:/a")!.send("s1", { kind: "text", text: "cc" });
    assert.deepEqual(sent, [["s1", { kind: "text", text: "continue" }]]);
  } finally {
    unregister();
  }
});

test("T815-U3: the window reads main's state and follows its changes", async () => {
  let notify: (state: ZaicodeSaipenSwitch) => void = () => assert.fail("not subscribed");
  const first = { byDefault: true, projects: { "c:/a": false }, sessions: {} } as const;
  connectZaicodeSaipenSwitch({
    getZaicodeSaipenSwitch: async () => first,
    onZaicodeSaipenSwitchChanged: (callback) => {
      notify = callback;
      return () => {};
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(useZaicodeSaipenSwitch.getState().state, first);
  notify(ZAICODE_SAIPEN_SWITCH_DEFAULT);
  assert.deepEqual(useZaicodeSaipenSwitch.getState().state, ZAICODE_SAIPEN_SWITCH_DEFAULT);
});

test("T815-U4: the power button turns SAIPEN off here, whatever level held it on", () => {
  const scope = { workspaceKey: "C:/a", sessionId: "s1" };
  for (const byDefault of [true, false]) {
    for (const own of [undefined, true, false]) {
      for (const chat of [undefined, true, false]) {
        const state: ZaicodeSaipenSwitch = {
          byDefault,
          projects: own === undefined ? { "c:/b": true } : { "c:/a": own, "c:/b": true },
          sessions: chat === undefined ? {} : { s1: chat },
        };
        if (!isZaicodeSaipenOn(state, scope)) continue;
        useZaicodeSaipenSwitch.setState({ state });
        let next = state;
        for (const change of zaicodeSaipenTurnOffChanges(scope)) next = applyZaicodeSaipenSwitchChange(next, change);
        assert.equal(isZaicodeSaipenOn(next, scope), false, JSON.stringify(state));
        assert.equal(isZaicodeSaipenOn(next, { workspaceKey: "C:/b" }), true, "another project keeps its choice");
        assert.equal(next.byDefault, byDefault, "one button never changes the app default");
      }
    }
  }
});

test("T815-U5: Turn SAIPEN on really turns it on, whatever level held it off", () => {
  const scope = { workspaceKey: "C:/a", sessionId: "s1" };
  for (const byDefault of [true, false]) {
    for (const own of [undefined, true, false]) {
      for (const chat of [undefined, true, false]) {
        const state: ZaicodeSaipenSwitch = {
          byDefault,
          projects: own === undefined ? {} : { "c:/a": own },
          sessions: chat === undefined ? {} : { s1: chat },
        };
        if (isZaicodeSaipenOn(state, scope)) continue;
        useZaicodeSaipenSwitch.setState({ state });
        const next = applyZaicodeSaipenSwitchChange(state, zaicodeSaipenTurnOnChange(scope));
        assert.equal(isZaicodeSaipenOn(next, scope), true, JSON.stringify(state));
        assert.equal(next.byDefault, byDefault, "one button never changes the other projects");
      }
    }
  }
});
