import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  readZaicodeOwnedProcessLedgers,
  recordZaicodeOwnedProcesses,
  type ZaicodeOwnedProcessLedger,
} from "@zcode/shared/zaicode-owned-processes";
import { selectZaicodeOrphanOwnedTrees, takeZaicodeOrphanOwnedTrees } from "../src/main/zaicodeOrphanOwned.js";
import { startEditor } from "../src/main/startEditor.js";
import {
  buildZaicodeOrphanSweepDeps,
  isZaicodeOwnedTree,
  releaseZaicodeOwnedTreesAtQuit,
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
  const store = {
    read: () => [{ path: "f", ledger: ledger(roots) }],
    drop: () => assert.fail("still named in the file"),
    isRunning: () => false,
  };
  const young = takeZaicodeOrphanOwnedTrees([child], T + 500, store);
  assert.deepEqual(young, [], "born after the cutoff: the owner may be closing it right now");
  const incomplete = takeZaicodeOrphanOwnedTrees([child], T + 5000, { ...store, isRunning: () => true });
  assert.deepEqual(incomplete, [], "Windows still knows the owner: the table came back incomplete");
  const nameless = row(500, 4, "ZAICODE.exe", 0);
  assert.deepEqual(pick([child, nameless], roots), [], "access denied: no birth, so no proof that it is another one");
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
      ledgers: { ...deps.ledgers!, isRunning: () => false },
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
      const start = (args, options) => spawn(process.execPath, args, { windowsHide: true, stdio: "ignore", ...options });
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
  const stranger = spawn(process.execPath, idle, { windowsHide: true, stdio: "ignore" });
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
    const living = file?.ledger.roots.filter((entry) => entry.exitedAt === undefined);
    assert.deepEqual(living?.map((entry) => entry.pid), [wrapped, loose], "alive, and not meant to stay");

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

const ended = (pid: number, at: number, exitedAt: number) => ({ ...root(pid, at), exitedAt });

test("T818-W10: what a root left after its own end is found, and only what it started while the PID was its own", () => {
  const roots = [ended(600, T + 1000, T + 5000), ended(610, T + 1000, T + 5000)];
  const rows = [
    row(701, 600, "python.exe", T + 3000), // cmd.exe ended, Python lives
    row(702, 701, "pythonw.exe", T + 30_000), // goes with 701, whenever it was born
    row(703, 600, "node.exe", T + 5001), // a stranger has the PID by now: not our child
    row(704, 610, "pythonw.exe", T + 2000), // Python ended, Pythonw lives
    row(705, 709, "python.exe", T + 2500), // its parent ended and was never recorded: no proof, so it stays
  ];
  assert.deepEqual(pick(rows, roots), [701, 704]);
  const strangers = [row(600, 4, "explorer.exe", T + 6000), row(706, 600, "cmd.exe", T + 7000)];
  assert.deepEqual(pick([...rows, ...strangers], roots), [701, 704], "the PID in other hands, with a child of its own");
});

test("T818-W11: what the operator uses stays: a window, a program an agent was asked to open", () => {
  const roots = [ended(600, T + 1000, T + 5000)];
  assert.deepEqual(pick([row(701, 600, "AutoHotkey.exe", T + 3000)], roots), []);
  const tool = row(701, 600, "pythonw.exe", T + 3000);
  assert.deepEqual(pick([{ ...tool, window: true }], roots), []);
  const below = row(702, 701, "editor.exe", T + 3500, { window: true });
  assert.deepEqual(pick([tool, below], roots), [], "its tree goes or stays as one");
  const tree = { candidate: tool, identity: tool, descendants: [below] };
  assert.equal(isZaicodeOwnedTree(tree, [tool, below]), false, "a window that opened since is seen right before the kill");
});

test("T818-W12: the journal: written in the same tick, whole up to a torn end, the ends kept", WINDOWS_ONLY, async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-t818-"));
  const stop = recordZaicodeOwnedProcesses("agent", dir);
  const only = () => readZaicodeOwnedProcessLedgers(dir)[0]!;
  try {
    const child = spawn(process.execPath, ["-e", ""], { windowsHide: true, stdio: "ignore" });
    await new Promise((resolve) => child.once("spawn", resolve));
    const begun = only();
    assert.deepEqual(begun.ledger.roots.map((entry) => [entry.pid, entry.exitedAt]), [[child.pid, undefined]]);
    await new Promise((resolve) => child.once("exit", resolve));
    const { path, ledger: done } = only();
    const [gone] = done.roots;
    assert.ok(gone?.exitedAt && gone.exitedAt >= gone.startedTo && done.aliveAt === gone.exitedAt);
    stop();

    const whole = readFileSync(path, "utf8");
    writeFileSync(path, whole.slice(0, -5));
    const torn = only().ledger;
    assert.equal(torn.roots[0]?.exitedAt, undefined);
    assert.equal(torn.aliveAt, torn.roots[0]?.startedTo, "without the last line the proof ends earlier, never later");
    writeFileSync(path, whole.slice(0, 20));
    assert.deepEqual(readZaicodeOwnedProcessLedgers(dir), [], "no first line, no permission");
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T818-W13: a long journal is shortened to the living and the newest ends", WINDOWS_ONLY, () => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-t818-"));
  const stop = recordZaicodeOwnedProcesses("agent", dir);
  // Only what the recorder hears from Node: no process is made.
  const start = (pid: number) => {
    const child = Object.assign(new EventEmitter(), { pid, spawnfile: "C:/Windows/System32/cmd.exe" });
    channel("child_process").publish({ process: child });
    child.emit("spawn");
    return child;
  };
  try {
    start(4);
    const count = 8000; // what a long agent run leaves behind
    for (let index = 1; index <= count; index += 1) start(1_000_000 + index).emit("exit");
    const { path, ledger: kept } = readZaicodeOwnedProcessLedgers(dir)[0]!;
    assert.ok(statSync(path).size < 1.1 * 1024 * 1024, `${statSync(path).size} bytes`);
    const pids = new Map(kept.roots.map((entry) => [entry.pid, entry.exitedAt]));
    assert.ok(pids.has(4) && pids.get(4) === undefined, "the living one stays");
    assert.ok(pids.get(1_000_000 + count), "so does the newest end");
    assert.equal(pids.has(1_000_001), false, "the oldest is gone");
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T818-W14: a full quit ends at once what Main, a Host or an agent left, and tells the truth about it", async () => {
  const main = row(400, 4, "ZAICODE.exe", T - 5000);
  const roots = [ended(600, T + 1000, T + 5000)];
  const own = { ...ledger([root(650, T + 1000)]), owner: { pid: 400, role: "main", seenAt: T } };
  const dropped: string[] = [];
  const logged: string[] = [];
  let rows = [main, row(650, 400, "cmd.exe", T + 1000), row(701, 600, "python.exe", T + 3000)];
  // The reading's own PowerShell: a child of Main as well, but the quit began before it.
  const reading = row(800, 400, "powershell.exe", T + 60_001);
  const deps = {
    scan: async () => [...rows, reading],
    kill: async (pid: number) => {
      if (pid === 701) rows = rows.filter((one) => one.pid !== pid);
      return pid === 701;
    },
    log: (message: string) => void logged.push(message),
    now: () => T + 60_000,
    ledgers: {
      read: () => [{ path: "agent", ledger: ledger(roots) }, { path: "main", ledger: own }],
      drop: (path: string) => void dropped.push(path),
      isRunning: () => false,
    },
  };
  const result = await releaseZaicodeOwnedTreesAtQuit(deps, 400);
  assert.deepEqual(result, { released: [701], unconfirmed: [650] });
  assert.match(logged.at(-1)!, /2 started processes were left, 1 confirmed gone, UNVERIFIED: pid 650/);
  rows = [main];
  await releaseZaicodeOwnedTreesAtQuit(deps, 400);
  assert.deepEqual(dropped, ["agent"], "Main's own file is still open: the next start removes it");

  const idle = { ...deps, ledgers: { ...deps.ledgers!, read: () => [] }, scan: () => assert.fail("nothing was started") };
  assert.deepEqual(await releaseZaicodeOwnedTreesAtQuit(idle, 400), { released: [], unconfirmed: [] });
  const blind = { ...deps, scan: async () => Promise.reject(new Error("no table")) };
  await releaseZaicodeOwnedTreesAtQuit(blind, 400);
  assert.match(logged.at(-1)!, /UNVERIFIED, no table/);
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
