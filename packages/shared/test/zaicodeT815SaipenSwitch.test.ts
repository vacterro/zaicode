import assert from "node:assert/strict";
import test from "node:test";
import {
  applyZaicodeSaipenSwitchChange,
  isZaicodeSaipenOn,
  normalizeZaicodeSaipenSwitch,
  zaicodeSaipenChoice,
  zaicodeSaipenProjectKey,
  zaicodeSaipenSwitchChangeSchema,
  zaicodeSaipenSwitchMirror,
  zcodeWorkspaceUpdateQualityPolicyParamsSchema,
  ZAICODE_SAIPEN_SWITCH_DEFAULT,
} from "@zcode/shared";

/** T-815: one model answers "is SAIPEN on here" for the window, the Host and the agent. */
const PROJECT = "V:\\Work\\Demo";
const START = ZAICODE_SAIPEN_SWITCH_DEFAULT;
const project = (choice: "inherit" | "on" | "off", workspaceKey = PROJECT) => ({ scope: "project", workspaceKey, choice }) as const;
const session = (choice: "inherit" | "on" | "off", sessionId = "s1") => ({ scope: "session", sessionId, choice }) as const;

test("T815-S1: everything is on until the operator switches it off", () => {
  assert.equal(isZaicodeSaipenOn(START, { workspaceKey: PROJECT, sessionId: "s1" }), true);
  assert.equal(isZaicodeSaipenOn(START, {}), true);
});

test("T815-S2: a project is one project in either slash direction and any case", () => {
  const off = applyZaicodeSaipenSwitchChange(START, project("off"));
  assert.equal(isZaicodeSaipenOn(off, { workspaceKey: "v:/work/demo/" }), false);
  assert.equal(isZaicodeSaipenOn(off, { workspaceKey: "V:/Work/Demo2" }), true);
  assert.deepEqual(applyZaicodeSaipenSwitchChange(off, project("inherit", "v:/work/demo")).projects, {});
  assert.equal(zaicodeSaipenProjectKey("V:\\"), "v:/", "a drive root keeps its slash");
  assert.equal(zaicodeSaipenProjectKey("/home/Me/x/"), "/home/Me/x", "a POSIX path keeps its case");
});

test("T815-S3: session beats project beats app default, and inherit hands the question down", () => {
  const here = { workspaceKey: PROJECT, sessionId: "s1" };
  const on = (state: typeof START) => isZaicodeSaipenOn(state, here);
  // Every combination of the three levels.
  for (const byDefault of [true, false]) {
    for (const own of ["inherit", "on", "off"] as const) {
      for (const chat of ["inherit", "on", "off"] as const) {
        let state = applyZaicodeSaipenSwitchChange(START, { scope: "app", on: byDefault });
        state = applyZaicodeSaipenSwitchChange(state, project(own));
        state = applyZaicodeSaipenSwitchChange(state, session(chat));
        const expected = chat !== "inherit" ? chat === "on" : own !== "inherit" ? own === "on" : byDefault;
        assert.equal(on(state), expected, `${byDefault}/${own}/${chat}`);
        assert.equal(zaicodeSaipenChoice(state, { workspaceKey: PROJECT }), own);
        assert.equal(zaicodeSaipenChoice(state, { sessionId: "s1" }), chat);
      }
    }
  }
});

test("T815-S3b: an explicit choice stays when the level below it changes", () => {
  const here = { workspaceKey: PROJECT, sessionId: "s1" };
  let state = applyZaicodeSaipenSwitchChange(START, session("on"));
  state = applyZaicodeSaipenSwitchChange(state, project("off"));
  assert.equal(isZaicodeSaipenOn(state, here), true, "this chat was told to keep SAIPEN");
  assert.equal(isZaicodeSaipenOn(state, { workspaceKey: PROJECT, sessionId: "s2" }), false);
  assert.deepEqual(zaicodeSaipenSwitchMirror(state, "v:/work/demo"), { project: false, sessions: { s1: true } });
  state = applyZaicodeSaipenSwitchChange(state, session("inherit"));
  assert.equal(isZaicodeSaipenOn(state, here), false);
  assert.deepEqual(state.sessions, {});
});

test("T815-S4: a damaged file reads as on", () => {
  for (const raw of [null, "x", [], { byDefault: "no", projects: 1, sessions: [] }, { projects: { [PROJECT]: "off", " ": false } }]) {
    assert.deepEqual(normalizeZaicodeSaipenSwitch(raw), { byDefault: true, projects: {}, sessions: {} });
  }
});

test("T815-S4b: an OFF stays OFF however many sessions are switched after it", () => {
  let state = applyZaicodeSaipenSwitchChange(START, session("off"));
  for (let index = 0; index < 2_000; index += 1) {
    state = applyZaicodeSaipenSwitchChange(state, {
      scope: "session",
      sessionId: `later-${index}`,
      choice: index % 2 ? "on" : "off",
    });
  }
  state = normalizeZaicodeSaipenSwitch(JSON.parse(JSON.stringify(state)));
  assert.equal(Object.keys(state.sessions).length, 2_001);
  assert.equal(isZaicodeSaipenOn(state, { workspaceKey: PROJECT, sessionId: "s1" }), false);
  assert.equal(zaicodeSaipenSwitchMirror(state, PROJECT).sessions.s1, false, "the agent is told as well");
  state = applyZaicodeSaipenSwitchChange(state, session("inherit"));
  assert.equal(Object.keys(state.sessions).length, 2_000, "only the operator takes a choice back");
});

test("T815-S5: the agent protocol carries the switch and refuses a malformed one", () => {
  const base = { workspace: { workspaceKey: "k", workspacePath: "C:/proj" }, policy: null };
  const accepts = (saipen: unknown) =>
    zcodeWorkspaceUpdateQualityPolicyParamsSchema.safeParse({ ...base, saipen }).success;
  assert.equal(accepts({ project: false, sessions: { s1: true } }), true);
  assert.equal(accepts({ project: "no", sessions: {} }), false);
  assert.equal(accepts({ project: true, sessions: {}, extra: 1 }), false);
  const change = (value: unknown) => zaicodeSaipenSwitchChangeSchema.safeParse(value).success;
  assert.equal(change(project("off")) && change(session("inherit")) && change({ scope: "app", on: false }), true);
  assert.equal(change({ scope: "session", choice: "off" }), false, "a session change names its session");
  assert.equal(change({ scope: "project", workspaceKey: "k", choice: "maybe" }), false);
});
