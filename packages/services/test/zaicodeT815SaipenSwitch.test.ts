import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import type { ZaicodeSaipenSwitch } from "@zcode/shared";
import {
  createZaicodeSaipenSwitchFileReader,
  projectHasSaipen,
  setZaicodeSaipenSwitchReader,
} from "../src/zaicode/zaicodeSaipenSwitch.js";
import { collectSaipenProducer } from "../src/zaicode/zaicodeSaipenCollect.js";
import { readSaipenPersistentGrant } from "../src/zaicode/zaicodeSaipenGrant.js";
import { querySaipenOwnership } from "../src/zaicode/zaicodeSaipenOwnership.js";
import { captureSaipenSource } from "../src/zaicode/zaicodeSaipenSourceIngress.js";
import { readSaipenAuditLayer } from "../src/zaicode/zaicodeSaipenAuditLayer.js";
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
