import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  readZaicodeOwnedProcessLedgers,
  type ZaicodeOwnedProcessLedger,
} from "@zcode/shared/zaicode-owned-processes";
import { selectZaicodeOrphanOwnedTrees, takeZaicodeOrphanOwnedTrees } from "../src/main/zaicodeOrphanOwned.js";
import { startEditor } from "../src/main/startEditor.js";
import {
  buildZaicodeOrphanSweepDeps,
  isZaicodeOwnedTree,
  sweepZaicodeOrphanAgentShells,
  type ZaicodeProcessRow,
} from "../src/main/zaicodeOrphanShells.js";

const WINDOWS_ONLY = process.platform === "win32" ? {} : { skip: "Windows process table" };
const T = Date.parse("2026-12-12T10:00:00Z");
const row = (pid: number, parentPid: number, name: string, createdAtMs: number, more = {}): ZaicodeProcessRow => ({
  pid,
  parentPid,
  name,
  commandLine: "",
  createdAtMs,
  ...more,
});
const ledger = (roots: ZaicodeOwnedProcessLedger["roots"]): ZaicodeOwnedProcessLedger => ({
  owner: { pid: 500, role: "agent", seenAt: T },
  aliveAt: T + 60_000,
  roots,
});
const root = (pid: number, at: number) => ({ pid, file: "x", startedFrom: at, startedTo: at + 20 });
const pick = (rows: ZaicodeProcessRow[], roots: ZaicodeOwnedProcessLedger["roots"]) =>
  selectZaicodeOrphanOwnedTrees(rows, [ledger(roots)]).map((found) => found.pid);

test("T818-W1: every kind of root is swept once its recorded owner is gone, whatever its image", () => {
  const rows = ["python.exe", "pythonw.exe", "cmd.exe", "powershell.exe", "node.exe", "owned-read.exe"].map(
    (name, index) => row(600 + index, 500, name, T + 1000 + index),
  );
  const roots = rows.map((entry) => root(entry.pid, entry.createdAtMs - 5));
  assert.deepEqual(pick(rows, roots), [600, 601, 602, 603, 604, 605]);
});

test("T818-W2: the same image next to it is never touched: a name, a PID or a parent alone prove nothing", () => {
  const rows = [
    row(600, 500, "python.exe", T + 1000),
    row(601, 500, "python.exe", T + 1000), // not in the file
    row(602, 777, "python.exe", T + 1000), // the recorded PID belongs to somebody else's child now
    row(603, 500, "python.exe", T + 90_000), // same PID and parent PID, born at another moment
  ];
  assert.deepEqual(pick(rows, [root(600, T + 990), root(602, T + 990), root(603, T + 990)]), [600]);
});

test("T818-W3: a living owner keeps everything; its PID in other hands does not count as living", () => {
  const child = row(600, 500, "node.exe", T + 1000);
  const roots = [root(600, T + 990)];
  assert.deepEqual(pick([child, row(500, 4, "ZAICODE.exe", T - 5000)], roots), []);
  assert.deepEqual(pick([child, row(500, 4, "notepad.exe", T + 50_000)], roots), [600]);
  const store = { read: () => [{ path: "f", ledger: ledger(roots) }], drop: () => assert.fail("still named in the file") };
  const young = takeZaicodeOrphanOwnedTrees([child], T + 500, store);
  assert.deepEqual(young, [], "born after the cutoff: the owner may be closing it right now");
});

test("T818-W8: a root that died with its owner hands over the children it had while its PID was proven", () => {
  const roots = [root(600, T + 1000)];
  const rows = [
    row(701, 600, "node.exe", T + 3000),
    row(702, 701, "python.exe", T + 4000), // goes with 701
    row(703, 600, "node.exe", T + 60_001), // after the file's last word: the PID may have changed hands
    row(704, 600, "node.exe", T - 1000), // before the root existed
  ];
  assert.deepEqual(pick(rows, roots), [701]);
  const reused = row(600, 4, "notepad.exe", T + 50_000);
  assert.deepEqual(pick([...rows, reused], roots), [701], "a stranger that got the PID later is not the root");
  const alive = row(600, 500, "cmd.exe", T + 1000);
  assert.deepEqual(pick([...rows, alive], roots), [600], "while the root lives its tree goes as one");
});

test("T818-W4: SAIPEN's own service is nobody's leftover, neither as a root nor inside a tree", () => {
  const service = row(601, 600, "python.exe", T + 2000, { independent: true });
  assert.deepEqual(pick([{ ...service, pid: 600, parentPid: 500, createdAtMs: T + 1000 }], [root(600, T + 990)]), []);
  const top = row(600, 500, "cmd.exe", T + 1000);
  const tree = { candidate: top, identity: top, descendants: [service] };
  assert.equal(isZaicodeOwnedTree(tree, [top, service]), false);
  assert.equal(isZaicodeOwnedTree({ ...tree, descendants: [] }, [top]), true);
});

test("T818-W5: a torn file is ignored; a finished one is dropped, one with a living root is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-t818-"));
  try {
    writeFileSync(join(dir, "500-1.json"), '{"owner":{"pid":500');
    writeFileSync(join(dir, "500-2.json"), JSON.stringify(ledger([root(600, T)])));
    writeFileSync(join(dir, "500-3.json"), JSON.stringify(ledger([root(601, T)])));
    const deps = buildZaicodeOrphanSweepDeps({ appStartedAtMs: T, log: () => {}, ownedProcessDir: dir });
    await sweepZaicodeOrphanAgentShells(T, {
      ...deps,
      scan: async () => [row(601, 500, "node.exe", T + 5)],
      now: () => T, // too young to be swept, so the file has to wait with it
    });
    assert.deepEqual(readdirSync(dir).sort(), ["500-1.json", "500-3.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T818-W6: live: what a crashed owner leaves is swept, the same image started by others stays", WINDOWS_ONLY, async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-t818-"));
  const module = pathToFileURL(join(import.meta.dirname, "../../shared/src/zaicode-owned-processes.ts")).href;
  const idle = ["-e", "setInterval(()=>{},1000)"];
  // An MCP server behind cmd.exe (what npx is), a root of its own, what the operator opened, and one already done.
  const nestedFile = join(dir, "nested.pid");
  const server = join(dir, "server.cjs");
  writeFileSync(server, `require("node:fs").writeFileSync(${JSON.stringify(nestedFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const npx = join(dir, "npx.cmd");
  writeFileSync(npx, `@"${process.execPath}" "${server}"\r\n`);
  const owner = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
      import { spawn } from "node:child_process";
      import { recordZaicodeOwnedProcesses, keepZaicodeProcessAfterQuit } from ${JSON.stringify(module)};
      recordZaicodeOwnedProcesses("agent", ${JSON.stringify(dir)});
      const start = (args, options) => spawn(process.execPath, args, { stdio: "ignore", ...options });
      const idle = ${JSON.stringify(idle)};
      const wrapped = spawn("cmd.exe", ["/d", "/c", ${JSON.stringify(npx)}], { stdio: "ignore", windowsHide: true });
      const loose = start(idle, { detached: true });
      const kept = keepZaicodeProcessAfterQuit(start(idle, { detached: true }));
      const done = start(idle);
      setTimeout(() => done.kill(), 100);
      setTimeout(() => console.log(JSON.stringify([wrapped.pid, loose.pid, kept.pid, done.pid])), 11500);
    `],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const stranger = spawn(process.execPath, idle, { stdio: "ignore" });
  const leftovers: number[] = [];
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const line = await new Promise<string>((resolve, reject) => {
      owner.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString()));
      owner.once("exit", () => reject(new Error("the owner died early")));
    });
    const [wrapped, loose, kept, done] = JSON.parse(line) as [number, number, number, number];
    const nested = Number(readFileSync(nestedFile, "utf8"));
    leftovers.push(loose, kept, nested);
    const [file] = readZaicodeOwnedProcessLedgers(dir);
    assert.deepEqual(file?.ledger.roots.map((entry) => entry.pid), [wrapped, loose], "alive, and not meant to stay");

    const closed = new Promise((resolve) => owner.once("exit", resolve));
    owner.kill();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(
      [wrapped, loose, kept, nested].map(alive),
      [false, true, true, true],
      "Windows ends only the plain direct child with its owner",
    );

    const real = buildZaicodeOrphanSweepDeps({ appStartedAtMs: Date.now(), log: () => {}, ownedProcessDir: dir });
    // The real process table, but only this test's part of it: a test never sweeps the operator's machine.
    const mine = new Set([wrapped, loose, kept, done, nested, stranger.pid, owner.pid]);
    const deps = { ...real, scan: async () => (await real.scan()).filter((entry) => mine.has(entry.pid)) };
    const result = await sweepZaicodeOrphanAgentShells(Date.now(), deps);
    assert.deepEqual(result.found.map((found) => found.pid).sort(), [loose, nested].sort());
    assert.deepEqual([...result.released].sort(), [loose, nested].sort(), "their exit is confirmed, not assumed");
    assert.deepEqual([loose, nested, kept, stranger.pid!].map(alive), [false, false, true, true]);
    assert.ok(existsSync(file!.path));
    await sweepZaicodeOrphanAgentShells(Date.now(), deps);
    assert.equal(existsSync(file!.path), false, "nothing is left to look for");
  } finally {
    for (const pid of [owner.pid!, stranger.pid!, ...leftovers]) if (alive(pid)) process.kill(pid);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T818-W7: what the operator opens from ZAICODE is detached and marked to stay", async () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, "../src/main", path), "utf8");
  for (const path of ["zaicodeEngines.ts", "zaicodeRouter.ts", "startEditor.ts"]) {
    const source = read(path);
    const detached = source.match(/detached: true/g)?.length;
    assert.ok(detached, path);
    assert.equal(source.match(/keepZaicodeProcessAfterQuit\(\s*spawn/g)?.length, detached, path);
  }
  await assert.rejects(startEditor("zaicode-no-such-editor.exe", []), /ENOENT/);
});

test("T818-W9: Main names the folder before any Host starts, and all three owners record", () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, "../../..", path), "utf8");
  const main = read("packages/desktop/src/main/index.ts");
  const named = main.indexOf("process.env[ZAICODE_OWNED_PROCESS_DIR_ENV] =");
  assert.ok(named > main.indexOf('app.setPath("userData"') && named < main.indexOf("app.whenReady()"));
  assert.match(main, /recordZaicodeOwnedProcesses\("main"\)/);
  assert.match(main, /ownedProcessDir: process\.env\[ZAICODE_OWNED_PROCESS_DIR_ENV\]/);
  assert.match(read("packages/desktop/src/host/index.ts"), /recordZaicodeOwnedProcesses\("host"\)/);
  assert.match(read("apps/zcode-cli/packages/cli/src/main.ts"), /recordZaicodeOwnedProcesses\("agent"\)/);
});
