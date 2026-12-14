import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ZaicodeRouterProcess,
  availableManagedRouterPort,
} from "../src/main/zaicodeRouterProcess.js";

// Windows keeps the child's working directory locked until it exits. Let the
// event loop process that exit between removal attempts.
function removeFixture(root: string) {
  return rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

test("private router avoids a busy loopback port and only admits its own child", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-router-child-"));
  const other = createServer((_req, res) => res.end("OK"));
  await new Promise<void>((ready) => other.listen(0, "127.0.0.1", ready));
  const address = other.address();
  assert.ok(address && typeof address !== "string");
  const port = await availableManagedRouterPort(address.port);
  assert.notEqual(port, address.port);
  mkdirSync(join(root, "app"));
  writeFileSync(
    join(root, "app", "server.js"),
    'require("node:http").createServer((_req,res)=>res.end("OK")).listen(Number(process.env.PORT), "127.0.0.1");',
  );
  const owned = new ZaicodeRouterProcess({
    port,
    packageDir: root,
    dataDir: join(root, "data"),
    logFile: join(root, "log"),
    execPath: process.execPath,
    verifyListener: true,
    autoRestart: false,
    startWaitMs: 8000,
  });
  t.after(() => {
    owned.stop();
    other.close();
    return removeFixture(root);
  });
  assert.equal(owned.verified, false);
  assert.equal(await owned.start(), true, owned.lastError ?? "could not verify child");
  assert.equal(owned.verified, true);
  owned.stop();
  assert.equal(owned.verified, false);
  assert.equal(other.listening, true);
});

function childRouter(t: { after: (fn: () => Promise<void>) => void }, listenerPid: (owned: ZaicodeRouterProcess) => (url: string) => Promise<number | null | undefined>) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-router-admit-"));
  mkdirSync(join(root, "app"));
  writeFileSync(
    join(root, "app", "server.js"),
    'require("node:http").createServer((_req,res)=>res.end("OK")).listen(Number(process.env.PORT), "127.0.0.1");',
  );
  let owned: ZaicodeRouterProcess | null = null;
  return availableManagedRouterPort(0).then((port) => {
    owned = new ZaicodeRouterProcess({
      port,
      packageDir: root,
      dataDir: join(root, "data"),
      logFile: join(root, "log"),
      execPath: process.execPath,
      verifyListener: true,
      autoRestart: false,
      startWaitMs: 8000,
      listenerPid: (url) => listenerPid(owned!)(url),
    });
    t.after(() => {
      owned?.stop();
      return removeFixture(root);
    });
    return owned;
  });
}

test("a listener lookup that fails or is slow is asked again instead of refusing the router's own child", async (t) => {
  let lookups = 0;
  const owned = await childRouter(t, (router) => async () => (++lookups < 3 ? undefined : router.pid));
  assert.equal(await owned.start(), true, owned.lastError ?? "could not verify child");
  assert.equal(owned.verified, true);
  assert.equal(lookups, 3);
});

test("another process on the private port is refused at once, not after the wait", async (t) => {
  let lookups = 0;
  const owned = await childRouter(t, () => async () => { lookups++; return 4; });
  assert.equal(await owned.start(), false);
  assert.equal(owned.verified, false);
  assert.equal(lookups, 1);
  assert.match(owned.lastError ?? "", /held by another process \(4\)/);
});
