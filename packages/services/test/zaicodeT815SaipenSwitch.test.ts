import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import type { ZaicodeSaipenSwitch } from "@zcode/shared";
import {
  createZaicodeSaipenSwitchFileReader,
  projectHasSaipen,
  projectHasSaipen0,
  setZaicodeSaipenSwitchReader,
} from "../src/zaicode/zaicodeSaipenSwitch.js";
import { collectSaipenProducer } from "../src/zaicode/zaicodeSaipenCollect.js";
import { readSaipenPersistentGrant } from "../src/zaicode/zaicodeSaipenGrant.js";
import { querySaipenOwnership } from "../src/zaicode/zaicodeSaipenOwnership.js";
import { captureSaipenSource } from "../src/zaicode/zaicodeSaipenSourceIngress.js";
import { readSaipenAuditLayer } from "../src/zaicode/zaicodeSaipenAuditLayer.js";
import { readSaipenMissionSnapshot } from "../src/zaicode/zaicodeSaipenMissionCard.js";
import {
  createZaicodeQualityMirror,
  type ZaicodeQualityMirrorPayload,
} from "../src/zcode-agent/zaicodeQualityMirror.js";

/** T-815: with SAIPEN off every Host gate treats the project as one that never had it. */
const roots: string[] = [];
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t815-"));
  roots.push(root);
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "STATE.md"), "phase: BUILD\n");
  writeFileSync(join(root, ".saipen", "BOARD.md"), "- [ ] T-1 [P1] open\n");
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

test("T815-H1: the folder decides while SAIPEN is on, the switch wins when it is off", () => {
  const root = project();
  assert.equal(projectHasSaipen(root), true);
  assert.equal(projectHasSaipen(join(root, "elsewhere")), false);
  setZaicodeSaipenSwitchReader(() => off(root));
  assert.equal(projectHasSaipen(root), false);
});

test("T12: the 8.x gate opens only for unmarked 8.x memory; a SAIPEN 0.x store (.saipen0/ or marked .saipen/) wins", () => {
  const legacy = project();
  assert.equal(projectHasSaipen(legacy), true);
  assert.equal(projectHasSaipen0(legacy), false);

  const both = project();
  mkdirSync(join(both, ".saipen0"));
  assert.equal(projectHasSaipen(both), false);
  assert.equal(projectHasSaipen0(both), true);

  // SAIPEN's canonical store: `.saipen/` marked `saipen-rebirth 1` is never 8.x memory.
  const canonical = project();
  writeFileSync(join(canonical, ".saipen", "format"), "saipen-rebirth 1\n");
  assert.equal(projectHasSaipen(canonical), false);
  assert.equal(projectHasSaipen0(canonical), true);

  // An 8.x project below a SAIPEN 0.x workspace belongs to that workspace's store.
  const nested = join(canonical, "old");
  mkdirSync(join(nested, ".saipen"), { recursive: true });
  assert.equal(projectHasSaipen(nested), false);
  assert.equal(projectHasSaipen0(nested), true);

  // A marker naming another format is damaged: neither generation drives it.
  const damaged = project();
  writeFileSync(join(damaged, ".saipen", "format"), "saipen-rebirth 9\n");
  assert.equal(projectHasSaipen(damaged), false);
  assert.equal(projectHasSaipen0(damaged), false);
});

test("T815-H2: ownership, grant, collect, source capture and the audit layer all stand down", async () => {
  const root = project();
  setZaicodeSaipenSwitchReader(() => off(root));
  const launched: string[] = [];
  const runLauncher = async () => {
    launched.push("launcher");
    throw new Error("SAIPEN must not be launched");
  };
  const deps = { runLauncher } as never;

  assert.equal((await querySaipenOwnership(root, deps)).authoritative, true);
  assert.equal((await readSaipenPersistentGrant(root, deps)).granted, false);
  const collected = await collectSaipenProducer({ workspacePath: root, producer: "saihunt" }, deps);
  assert.equal(collected.ok === false && collected.code, "NOT_SAIPEN_PROJECT");
  const source = join(root, "task.md");
  writeFileSync(source, "task");
  const captured = await captureSaipenSource({ workspacePath: root, filePath: source } as never, deps);
  assert.equal(captured.ok === false && captured.code, "NOT_SAIPEN_PROJECT");
  const layer = await readSaipenAuditLayer(root, "audit/a.md", "0".repeat(64), "2026-12-12T00:00:00Z", deps);
  assert.match(JSON.stringify(layer), /not governed by SAIPEN/);
  assert.deepEqual(launched, []);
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

test("T815-H5: switched off, a SAIPEN 0.x store (canonical or transitional) is a plain project and the binary is never asked", async () => {
  const canonical = mkdtempSync(join(tmpdir(), "zaicode-t815-"));
  const transitional = mkdtempSync(join(tmpdir(), "zaicode-t815-"));
  roots.push(canonical, transitional);
  mkdirSync(join(canonical, ".saipen"));
  writeFileSync(join(canonical, ".saipen", "format"), "saipen-rebirth 1\n");
  mkdirSync(join(transitional, ".saipen0"));
  const asked: string[] = [];
  const saipen0 = {
    exe: "saipen.exe",
    run: async (_exe: string, _args: string[], cwd: string) => {
      asked.push(cwd);
      throw new Error("the binary must not be asked");
    },
  };
  for (const root of [canonical, transitional]) {
    assert.equal(projectHasSaipen0(root), true, "on: the 0.x store governs");
    setZaicodeSaipenSwitchReader(() => off(root));
    assert.equal(projectHasSaipen0(root), false);
    assert.equal(projectHasSaipen(root), false, "off is not a fall back to the 8.x layer");
    const mission = await readSaipenMissionSnapshot(root, {}, { saipen0 });
    assert.equal(mission.governed, false);
    assert.equal(mission.ok, true);
    setZaicodeSaipenSwitchReader(null);
  }
  assert.deepEqual(asked, []);
});
