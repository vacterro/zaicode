import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CrossProcessStatusStore,
  SaipenStatusShare,
} from "../src/zaicode/zaicodeSaipenStatusShare.js";

function tempCacheDir() {
  return mkdtempSync(join(tmpdir(), "zaicode-t819-status-"));
}

test("T-819: authority publish serves subsequent cross-process projection read with zero extra launches", async () => {
  const dir = tempCacheDir();
  try {
    let now = 1_000;
    const storeA = new CrossProcessStatusStore({ dir });
    const storeB = new CrossProcessStatusStore({ dir });
    const hostAuthority = new SaipenStatusShare({
      stamp: () => "stamp-1",
      now: () => now,
      crossProcess: storeA,
      mode: "authority",
    });
    const desktopProjection = new SaipenStatusShare({
      stamp: () => "stamp-1",
      now: () => now,
      crossProcess: storeB,
      mode: "projection",
      ttlMs: 30_000,
    });

    let hostCalls = 0;
    let desktopCalls = 0;
    const authOut = await hostAuthority.status(
      async () => {
        hostCalls += 1;
        return '{"ok":true,"phase":"BUILD","from":"host"}';
      },
      "saipen.cmd",
      "V:/proj",
    );
    now += 500;
    const projOut = await desktopProjection.status(
      async () => {
        desktopCalls += 1;
        return '{"ok":true,"phase":"BUILD","from":"desktop"}';
      },
      "saipen.cmd",
      "V:/proj",
    );

    assert.equal(projOut, authOut, "Desktop Main reuses Host's fresh verified status");
    assert.equal(hostCalls, 1);
    assert.equal(desktopCalls, 0);
    assert.equal(desktopProjection.getMetrics().crossProcessHits, 1);
    assert.equal(desktopProjection.getMetrics().launches, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-819: concurrent Host and Desktop Main reads join one in-flight launch across processes", async () => {
  const dir = tempCacheDir();
  try {
    const storeA = new CrossProcessStatusStore({ dir });
    const storeB = new CrossProcessStatusStore({ dir });
    const hostAuthority = new SaipenStatusShare({
      stamp: () => "stamp-same",
      crossProcess: storeA,
      mode: "authority",
    });
    const desktopProjection = new SaipenStatusShare({
      stamp: () => "stamp-same",
      crossProcess: storeB,
      mode: "projection",
      ttlMs: 30_000,
    });

    const gate = Promise.withResolvers<string>();
    let hostLaunches = 0;
    let desktopLaunches = 0;

    const hostPromise = hostAuthority.status(
      async () => {
        hostLaunches += 1;
        return gate.promise;
      },
      "saipen.cmd",
      "V:/proj",
    );

    // Wait one tick so Host acquires the cross-process lock before Desktop Main starts.
    await new Promise((r) => setTimeout(r, 20));

    const desktopPromise = desktopProjection.status(
      async () => {
        desktopLaunches += 1;
        return '{"from":"desktop-fallback"}';
      },
      "saipen.cmd",
      "V:/proj",
      { pollMs: 15, maxWaitMs: 5_000 },
    );

    await new Promise((r) => setTimeout(r, 40));
    gate.resolve('{"ok":true,"from":"host-inflight"}');

    const [a, b] = await Promise.all([hostPromise, desktopPromise]);
    assert.equal(a, '{"ok":true,"from":"host-inflight"}');
    assert.equal(b, '{"ok":true,"from":"host-inflight"}');
    assert.equal(hostLaunches, 1);
    assert.equal(desktopLaunches, 0, "Desktop Main joined Host's in-flight read without launching");
    assert.equal(desktopProjection.getMetrics().crossProcessJoins, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-819: authority admission is NEVER served from a cached UI projection", async () => {
  const dir = tempCacheDir();
  try {
    const now = 5_000;
    const storeA = new CrossProcessStatusStore({ dir });
    const storeB = new CrossProcessStatusStore({ dir });
    const desktopProjection = new SaipenStatusShare({
      stamp: () => "stamp-auth",
      now: () => now,
      crossProcess: storeA,
      mode: "projection",
      ttlMs: 30_000,
    });
    const hostAuthority = new SaipenStatusShare({
      stamp: () => "stamp-auth",
      now: () => now,
      crossProcess: storeB,
      mode: "authority",
    });

    await desktopProjection.status(
      async () => '{"ok":true,"source":"cached-ui-projection"}',
      "saipen.cmd",
      "V:/proj",
    );

    let authorityLaunches = 0;
    const authorityResult = await hostAuthority.status(
      async () => {
        authorityLaunches += 1;
        return '{"ok":true,"source":"live-authority"}';
      },
      "saipen.cmd",
      "V:/proj",
    );

    assert.equal(authorityLaunches, 1, "authority admission MUST run fresh, never serving cached projection");
    assert.equal(authorityResult, '{"ok":true,"source":"live-authority"}');
    assert.equal(hostAuthority.getMetrics().authorityProjectionBypasses, 1);
    assert.equal(hostAuthority.getMetrics().crossProcessHits, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-819: changed stamp during read rejects stale answer and writes nothing to cross-process cache", async () => {
  const dir = tempCacheDir();
  try {
    let stamp = "gen-1";
    const store = new CrossProcessStatusStore({ dir });
    const host = new SaipenStatusShare({
      stamp: () => stamp,
      crossProcess: store,
      mode: "authority",
    });

    await assert.rejects(
      host.status(
        async () => {
          stamp = "gen-2";
          return '{"stale":true}';
        },
        "saipen.cmd",
        "V:/proj",
      ),
      /stale/i,
    );
    assert.equal(host.getMetrics().staleRejections, 1);
    assert.equal(
      store.read("saipen.cmd\u0000V:/proj", "gen-1", { now: Date.now(), ttlMs: 30_000, allowProjection: true }),
      null,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-819: dead owner PID lock is recovered automatically", async () => {
  const dir = tempCacheDir();
  try {
    const store = new CrossProcessStatusStore({ dir, isPidAlive: () => false });
    const key = "saipen.cmd\u0000V:/proj";
    // Acquire once, then leave a lock owned by a dead PID (simulated via isPidAlive => false).
    const first = store.acquireFlight(key, "s1", 100);
    assert.equal(first.acquired, true);
    // Simulate a second store seeing the lock from a dead owner:
    const second = store.acquireFlight(key, "s1", 150);
    assert.equal(second.acquired, true, "stale dead-PID lock was cleared and re-acquired");
    second.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-819: Desktop Main projection routes through runSharedSaipenProjection", () => {
  const src = readFileSync(
    new URL("../../desktop/src/main/zaicodeSaipenProjection.ts", import.meta.url),
    "utf8",
  );
  assert.match(src, /runSharedSaipenProjection\(/);
});
