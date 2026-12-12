import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import {
  inspectZaicodeSaipenFolder,
  trashZaicodeSaipenFolder,
  type ZaicodeSaipenFolderWorld,
} from "../src/main/zaicodeSaipenFolder.js";
import { changeZaicodeSaipenSwitch, readZaicodeSaipenSwitch } from "../src/main/zaicodeSaipenSwitchStore.js";

/** T-815: the wipe takes one `.saipen/` directory and nothing else; the switch file survives two windows. */
const roots: string[] = [];
function folder(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "zaicode-t815-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A machine where this project is neither the home folder nor the SAIPEN installation. */
const world = (over: Partial<ZaicodeSaipenFolderWorld> = {}): ZaicodeSaipenFolderWorld => ({
  homeDir: join(tmpdir(), "zaicode-t815-no-home"),
  saipenHome: async () => null,
  now: () => Date.now(),
  ...over,
});
const withSaipen = () => {
  const root = folder();
  mkdirSync(join(root, ".saipen", "recovery", "ops"), { recursive: true });
  return root;
};

test("T815-D1: the confirmation is told what is inside", async () => {
  const root = folder();
  assert.equal(await inspectZaicodeSaipenFolder(root, world()), null);
  mkdirSync(join(root, ".saipen", "evidence"), { recursive: true });
  writeFileSync(join(root, ".saipen", "BOARD.md"), "# BOARD\n## TODO\n- [ ] T-1 [P1] one\n- [ ] T-2 [P2] two\n## DONE\n- [x] T-3 [P1] three\n");
  writeFileSync(join(root, ".saipen", "evidence", "a.bin"), Buffer.alloc(1000));
  const info = await inspectZaicodeSaipenFolder(root, world());
  assert.equal(info?.path, join(root, ".saipen"));
  assert.equal(info?.refusal, null);
  assert.equal(info?.files, 2);
  assert.ok((info?.bytes ?? 0) > 1000);
  assert.equal(info?.partial, false);
  assert.equal(info?.openTickets, 2);
});

test("T815-D2: only the project's own .saipen goes to the bin", async () => {
  const root = folder();
  const trashed: string[] = [];
  const trash = async (path: string) => void trashed.push(path);
  await assert.rejects(trashZaicodeSaipenFolder(root, "", trash, world()), /No \.saipen folder/);
  await assert.rejects(trashZaicodeSaipenFolder("relative/path", "", trash, world()), /absolute/);

  const elsewhere = folder();
  symlinkSync(elsewhere, join(root, ".saipen"), "junction");
  assert.equal((await inspectZaicodeSaipenFolder(root, world()))?.refusal, "link");
  await assert.rejects(trashZaicodeSaipenFolder(root, "", trash, world()), /not deleted: link/);
  assert.equal(existsSync(elsewhere), true);

  const own = withSaipen();
  const alias = join(folder(), "alias");
  symlinkSync(own, alias, "junction");
  const info = await inspectZaicodeSaipenFolder(alias, world());
  assert.ok(info);
  await trashZaicodeSaipenFolder(alias, info.identity, trash, world());
  assert.deepEqual(trashed, [join(own, ".saipen")], "a linked project path names the real folder");
});

test("T815-D3: what other projects depend on is never deleted", async () => {
  const trash = async () => assert.fail("must not be deleted");
  const root = withSaipen();
  const shared = async (over: Partial<ZaicodeSaipenFolderWorld>) => {
    assert.equal((await inspectZaicodeSaipenFolder(root, world(over)))?.refusal, "shared");
    await assert.rejects(trashZaicodeSaipenFolder(root, "", trash, world(over)), /not deleted: shared/);
  };
  await shared({ homeDir: root });
  await shared({ homeDir: join(root, "users", "me") });
  await shared({ saipenHome: async () => root });
  const inside = join(root, ".saipen", "home");
  mkdirSync(inside);
  await shared({ saipenHome: async () => inside });
  // An installation elsewhere, even next door with the same prefix, is no obstacle.
  const next = `${root}-next`;
  mkdirSync(next);
  roots.push(next);
  assert.equal((await inspectZaicodeSaipenFolder(root, world({ saipenHome: async () => next })))?.refusal, null);
});

test("T815-D4: a command that is writing now blocks the wipe, a dead one does not", async () => {
  const root = withSaipen();
  const journal = join(root, ".saipen", "recovery", "ops", "op-1.json");
  writeFileSync(journal, "{}");
  assert.equal((await inspectZaicodeSaipenFolder(root, world()))?.refusal, "busy");
  await assert.rejects(trashZaicodeSaipenFolder(root, "", async () => assert.fail("busy"), world()), /not deleted: busy/);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(journal, old, old);
  assert.equal((await inspectZaicodeSaipenFolder(root, world()))?.refusal, null);
});

test("T815-D5: each change is read, applied and written whole", () => {
  const path = join(folder(), "nested", "switch.json");
  assert.deepEqual(readZaicodeSaipenSwitch(path), { byDefault: true, projects: {}, sessions: {} });
  changeZaicodeSaipenSwitch(path, { scope: "project", workspaceKey: "C:/a", choice: "off" });
  changeZaicodeSaipenSwitch(path, { scope: "session", sessionId: "s1", choice: "on" });
  changeZaicodeSaipenSwitch(path, { scope: "app", on: false });
  const saved = { byDefault: false, projects: { "c:/a": false }, sessions: { s1: true } };
  assert.deepEqual(readZaicodeSaipenSwitch(path), saved);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), saved);
  assert.deepEqual(readdirSync(join(path, "..")), ["switch.json"], "no temporary file stays behind");
});

test("T815-D6: confirmation cannot be reused for a replacement at the same path", async () => {
  const root = withSaipen();
  const path = join(root, ".saipen");
  const info = await inspectZaicodeSaipenFolder(root, world());
  assert.ok(info);
  const trash = async () => assert.fail("stale confirmation");
  await assert.rejects(trashZaicodeSaipenFolder(root, "", trash, world()), /inspect/);
  renameSync(path, join(root, "previous"));
  mkdirSync(path);
  await assert.rejects(trashZaicodeSaipenFolder(root, info.identity, trash, world()), /inspect/);
});

test("T815-D7: confirmation cannot follow a redirected project junction", async () => {
  const alias = join(folder(), "project");
  symlinkSync(withSaipen(), alias, "junction");
  const info = await inspectZaicodeSaipenFolder(alias, world());
  assert.ok(info);
  renameSync(alias, join(alias, "..", "previous"));
  symlinkSync(withSaipen(), alias, "junction");
  const trash = async () => assert.fail("different project");
  await assert.rejects(trashZaicodeSaipenFolder(alias, info.identity, trash, world()), /inspect/);
});

test("T815-D8: a journal directory that cannot be read blocks reset", async () => {
  const root = withSaipen();
  const info = await inspectZaicodeSaipenFolder(root, world());
  assert.ok(info);
  const ops = join(root, ".saipen", "recovery", "ops");
  renameSync(ops, join(root, "previous"));
  writeFileSync(ops, "not a directory");
  const trash = async () => assert.fail("unknown transaction state");
  await assert.rejects(trashZaicodeSaipenFolder(root, info.identity, trash, world()), /busy/);
});
