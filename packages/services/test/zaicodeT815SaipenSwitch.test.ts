import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import type { ZaicodeSaipenSwitch } from "@zcode/shared";
import {
  createZaicodeSaipenSwitchFileReader,
  projectHasSaipen0,
  setZaicodeSaipenSwitchReader,
} from "../src/zaicode/zaicodeSaipenSwitch.js";
import { readSaipenMissionSnapshot } from "../src/zaicode/zaicodeSaipenMissionCard.js";
import {
  createZaicodeQualityMirror,
  type ZaicodeQualityMirrorPayload,
} from "../src/zcode-agent/zaicodeQualityMirror.js";

/** T-815: with SAIPEN off every Host gate treats the project as one that never had it. */
const roots: string[] = [];
function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t815-"));
  roots.push(root);
  return root;
}
/** Retired SAIPEN 8.x memory: an unmarked `.saipen/` with the old files in it. */
function legacyProject(): string {
  const root = folder();
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "STATE.md"), "phase: BUILD\n");
  writeFileSync(join(root, ".saipen", "BOARD.md"), "- [ ] T-1 [P1] open\n");
  return root;
}
/** SAIPEN 0.x canonical store: `.saipen/` marked `saipen-rebirth 1`. */
function canonicalProject(): string {
  const root = folder();
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "format"), "saipen-rebirth 1\n");
  return root;
}
afterEach(() => {
  setZaicodeSaipenSwitchReader(null);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const off = (root: string): ZaicodeSaipenSwitch => ({
  byDefault: true,
  projects: { [root.replaceAll("\\", "/").toLowerCase()]: false },
  sessions: {},
});

test("T815-H1: the store decides while SAIPEN is on, the switch wins when it is off", () => {
  const root = canonicalProject();
  assert.equal(projectHasSaipen0(root), true);
  assert.equal(projectHasSaipen0(folder()), false, "a plain folder");
  setZaicodeSaipenSwitchReader(() => off(root));
  assert.equal(projectHasSaipen0(root), false);
});

test("T24: SAIPEN 8.x memory and a stray .saipen0/ govern nothing; a marked .saipen/ does", () => {
  const legacy = legacyProject();
  assert.equal(projectHasSaipen0(legacy), false, "the retired 8.x layer is gone, not a fallback");

  const both = legacyProject();
  mkdirSync(join(both, ".saipen0"));
  assert.equal(projectHasSaipen0(both), false, ".saipen0/ is not an active project store");

  const canonical = canonicalProject();
  assert.equal(projectHasSaipen0(canonical), true);

  // An 8.x project below a SAIPEN 0.x workspace belongs to that workspace's store.
  const nested = join(canonical, "old");
  mkdirSync(join(nested, ".saipen"), { recursive: true });
  assert.equal(projectHasSaipen0(nested), true);

  // A marker naming another format is damaged: nothing drives it.
  const damaged = legacyProject();
  writeFileSync(join(damaged, ".saipen", "format"), "saipen-rebirth 9\n");
  assert.equal(projectHasSaipen0(damaged), false);
});

test("T24: 8.x memory alone is a plain project to the Director: no mission, the binary is never asked", async () => {
  const legacy = legacyProject();
  const asked: string[] = [];
  const saipen0 = {
    exe: "saipen.exe",
    run: async (_exe: string, _args: string[], cwd: string) => {
      asked.push(cwd);
      throw new Error("the binary must not be asked");
    },
  };
  const mission = await readSaipenMissionSnapshot(legacy, {}, { saipen0 });
  assert.equal(mission.governed, false);
  assert.equal(mission.ok, true);
  assert.deepEqual(asked, []);
});

test("T815-H3: the file reader follows the file and survives a half-written one", () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t815-"));
  roots.push(root);
  const path = join(root, "switch.json");
  const read = createZaicodeSaipenSwitchFileReader(path);
  assert.deepEqual(read(), { byDefault: true, projects: {}, sessions: {} }, "no file = everything on");

  const write = (text: string, second: number) => {
    writeFileSync(path, text);
    utimesSync(path, second, second);
  };
  write('{"projects":{"C:/a":false},"sessions":{}}', 1000);
  assert.deepEqual(read().projects, { "c:/a": false });
  write('{"projects":', 2000);
  assert.deepEqual(read().projects, { "c:/a": false }, "the last good answer stays");
  write('{"projects":{},"sessions":{"s1":false}}', 3000);
  assert.deepEqual(read(), { byDefault: true, projects: {}, sessions: { s1: false } });
});

test("T815-H4: the agent hears about the switch when it changes, in both directions", async () => {
  const pushes: ZaicodeQualityMirrorPayload[] = [];
  let saipen = { project: true, sessions: {} as Record<string, boolean> };
  const mirror = createZaicodeQualityMirror({
    resolveSaipen: () => saipen,
    onReadError: (_key, error) => assert.fail(String(error)),
    onPushError: (_key, error) => assert.fail(String(error)),
  });
  const push = async (payload: ZaicodeQualityMirrorPayload) => void pushes.push(payload);

  await mirror.sync("ws", push);
  assert.deepEqual(pushes, [], "never touched = nothing to say");
  saipen = { project: false, sessions: {} };
  await mirror.sync("ws", push);
  await mirror.sync("ws", push);
  assert.deepEqual(pushes, [{ policy: null, saipen }]);
  saipen = { project: true, sessions: {} };
  await mirror.sync("ws", push);
  assert.deepEqual(pushes.at(-1), { policy: null, saipen }, "switching it back on is told as well");
  assert.equal(pushes.length, 2);
});

test("T815-H5: switched off, a canonical SAIPEN 0.x store is a plain project and the binary is never asked", async () => {
  const canonical = canonicalProject();
  const stray = folder();
  mkdirSync(join(stray, ".saipen0"));
  const asked: string[] = [];
  const saipen0 = {
    exe: "saipen.exe",
    run: async (_exe: string, _args: string[], cwd: string) => {
      asked.push(cwd);
      throw new Error("the binary must not be asked");
    },
  };
  assert.equal(projectHasSaipen0(stray), false, ".saipen0/ alone is a plain project even when the switch is on");
  for (const root of [canonical, stray]) {
    if (root === canonical) assert.equal(projectHasSaipen0(root), true, "on: the 0.x store governs");
    setZaicodeSaipenSwitchReader(() => off(root));
    assert.equal(projectHasSaipen0(root), false);
    const mission = await readSaipenMissionSnapshot(root, {}, { saipen0 });
    assert.equal(mission.governed, false);
    assert.equal(mission.ok, true);
    setZaicodeSaipenSwitchReader(null);
  }
  assert.deepEqual(asked, []);
});
