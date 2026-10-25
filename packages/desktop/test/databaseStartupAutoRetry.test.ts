import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { DatabaseStartupState } from "@zcode/shared";
import {
  DatabaseStartupCoordinator,
  type DatabaseStartupAutoRetryScheduler,
} from "../src/host/databaseStartupCoordinator.js";

/**
 * SRC-317:T-426 — an ordinary recoverable startup fault used to park the whole
 * application on the failure screen until a human clicked Retry, even though the
 * code had already classified the error as safe to retry. These pin the automatic
 * path: it must recover a transient fault on its own, must stop at a bounded
 * budget, must never touch a fault the classifier refuses, and must never race an
 * operator's manual retry into a double execution.
 */

/** A scheduler the test advances by hand: no real sleeping, no timing flake. */
function fakeScheduler() {
  const queue: { callback: () => void; delayMs: number; cancelled: boolean }[] = [];
  const scheduler: DatabaseStartupAutoRetryScheduler = {
    schedule: (callback, delayMs) => {
      const entry = { callback, delayMs, cancelled: false };
      queue.push(entry);
      return entry;
    },
    cancel: (handle) => {
      (handle as { cancelled: boolean }).cancelled = true;
    },
  };
  return {
    scheduler,
    pending: () => queue.filter((entry) => !entry.cancelled),
    delays: () => queue.map((entry) => entry.delayMs),
    async runPending() {
      const live = queue.filter((entry) => !entry.cancelled);
      queue.length = 0;
      for (const entry of live) entry.callback();
      // 每次触发都是 async：让它的 await 链跑完再断言。
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    /**
     * A timer that had already fired into the event loop before cancel() landed.
     * clearTimeout cannot un-queue that callback, so the coordinator itself has to
     * refuse it. This is the only way to exercise that guard honestly.
     */
    /** Capture the handle of a specific armed timer so the test can fire it later. */
    first: () => queue[0],
    /** Fire one captured timer even though it may have been superseded or cancelled. */
    async fire(entry: { callback: () => void }) {
      const index = queue.indexOf(entry as never);
      if (index >= 0) queue.splice(index, 1);
      entry.callback();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

/** A transient SQLite failure the classifier reads as io_error (errcode 10). */
function ioError() {
  return Object.assign(new Error("disk I/O error"), { errcode: 10 });
}

/** A structural failure nobody may retry automatically (errcode 11 = corrupt). */
function corruptError() {
  return Object.assign(new Error("database disk image is malformed"), { errcode: 11 });
}

function coordinator(
  prepare: (report: (phase: DatabaseStartupState["phase"]) => void) => Promise<void>,
  options: { maxAttempts?: number; scheduler?: DatabaseStartupAutoRetryScheduler } = {},
) {
  const published: DatabaseStartupState[] = [];
  const fake = fakeScheduler();
  const instance = new DatabaseStartupCoordinator({
    prepare: async (report) => prepare(report as never),
    publish: (state) => published.push(state),
    autoRetry: { maxAttempts: options.maxAttempts ?? 3, delayMs: (attempt) => attempt * 10 },
    scheduler: options.scheduler ?? fake.scheduler,
  });
  return { coordinator: instance, published, fake };
}

test("a transient startup fault recovers on its own, with no operator input", async () => {
  let calls = 0;
  const { coordinator: subject, published, fake } = coordinator(async (report) => {
    calls += 1;
    report("starting");
    // 第一次是一次瞬时 I/O 故障；第二次同一个操作成功。
    if (calls === 1) throw ioError();
  });

  await subject.start();
  assert.equal(subject.snapshot.phase, "failed", "the first attempt really failed");
  assert.equal(subject.snapshot.errorCode, "io_error");
  assert.equal(fake.pending().length, 1, "a retryable failure must arm exactly one retry");

  await fake.runPending();

  assert.equal(calls, 2, "the automatic retry actually ran the prepare again");
  assert.equal(subject.snapshot.phase, "ready", "the app reached ready without anyone clicking");
  assert.equal(subject.snapshot.errorCode, undefined, "a recovered attempt carries no stale error");
  assert.ok(
    published.some((state) => state.phase === "ready"),
    "the recovery is published, so the UI leaves the failure screen",
  );
});

test("an exhausted budget stops auto-retrying and keeps the manual retry available", async () => {
  let calls = 0;
  const { coordinator: subject, fake } = coordinator(
    async () => {
      calls += 1;
      throw ioError();
    },
    { maxAttempts: 2 },
  );

  await subject.start();
  for (let i = 0; i < 5; i += 1) await fake.runPending();

  assert.equal(calls, 3, "one initial attempt plus exactly two automatic retries");
  assert.equal(subject.snapshot.phase, "failed");
  assert.equal(fake.pending().length, 0, "a spent budget must not keep scheduling forever");

  // 预算耗尽不等于放弃：操作员仍然可以手动重试。
  await subject.retry(subject.snapshot.attemptId);
  assert.equal(calls, 4, "the operator's explicit retry still runs");
});

test("a fault the classifier refuses is never retried automatically", async () => {
  let calls = 0;
  const { coordinator: subject, fake } = coordinator(async () => {
    calls += 1;
    throw corruptError();
  });

  await subject.start();

  assert.equal(subject.snapshot.errorCode, "corrupt");
  assert.equal(
    fake.pending().length,
    0,
    "corrupt is not retryable; scheduling it would hide a real problem behind a loop",
  );
  await subject.retry(subject.snapshot.attemptId);
  assert.equal(calls, 1, "even a manual retry is refused by the existing classifier");
});

test("a failure inside service startup is never retried automatically", async () => {
  let calls = 0;
  const { coordinator: subject, fake } = coordinator(async (report) => {
    calls += 1;
    // 服务已部分装配：重跑会重复启动副作用，所以拒绝自动恢复。
    report("starting_services");
    throw ioError();
  });

  await subject.start();

  assert.equal(subject.snapshot.phase, "failed");
  assert.equal(subject.snapshot.failedPhase, "starting_services");
  assert.equal(fake.pending().length, 0);
  assert.equal(calls, 1);
});

test("a manual retry during the automatic wait wins, and the failure is not retried twice", async () => {
  let calls = 0;
  let succeedOn = 2;
  const { coordinator: subject, fake } = coordinator(async () => {
    calls += 1;
    if (calls !== succeedOn) throw ioError();
  });

  await subject.start();
  assert.equal(fake.pending().length, 1, "the automatic retry is armed");

  // 操作员在自动重试等待期间点了重试。
  await subject.retry(subject.snapshot.attemptId);
  assert.equal(calls, 2);
  assert.equal(subject.snapshot.phase, "ready");
  assert.equal(
    fake.pending().length,
    0,
    "the operator's retry cancels the armed automatic one instead of running both",
  );

  // 即使那个已取消的计时器真的被误触，也不能再跑第三次。
  await fake.runPending();
  assert.equal(calls, 2, "no second execution after the manual retry already succeeded");
});

test("a superseded timer cannot start a retry while the app is still failed", async () => {
  let calls = 0;
  const { coordinator: subject, fake } = coordinator(async () => {
    calls += 1;
    // 每一次都失败：这样手动重试之后 still failed，canRetryDatabaseStartup 仍为真，
    // retryNow 自己的守卫拦不住一个过期的旧回调——只能靠排程时的 attemptId 判据。
    throw ioError();
  });

  await subject.start();
  assert.equal(calls, 1);
  const superseded = fake.first();
  const staleId = subject.snapshot.attemptId;
  assert.ok(superseded, "the first automatic retry is armed");

  await subject.retry(staleId);
  assert.equal(calls, 2, "the operator's retry ran");
  assert.equal(subject.snapshot.phase, "failed", "and failed again, so a retry is still legal");

  // 现在放行那个属于「手动重试之前」那次失败的计时器。
  await fake.fire(superseded);
  assert.equal(calls, 2, "a superseded timer must not add an execution the operator never asked for");
});

test("the production host wrapper disposes the coordinator, not just the abort signal", async () => {
  // 只测协调器会漏掉真实接线：createHostDatabaseStartup 的 dispose 若不转给
  // coordinator，自动重试就会在宿主退出后才发起 SQL。源码断言证明这条边存在。
  const source = readFileSync(
    new URL("../src/host/hostDatabaseStartup.ts", import.meta.url),
    "utf8",
  );
  const disposeBody = source.slice(source.indexOf("return {"));
  assert.match(
    disposeBody,
    /coordinator\.dispose\(\)/,
    "the wrapper must cancel pending automatic retries on shutdown",
  );
});

test("disposing the host cancels a pending automatic retry", async () => {
  let calls = 0;
  const { coordinator: subject, fake } = coordinator(async () => {
    calls += 1;
    throw ioError();
  });

  await subject.start();
  assert.equal(fake.pending().length, 1);

  subject.dispose();
  await fake.runPending();

  assert.equal(calls, 1, "shutdown must not start new SQL work");
});

test("a stale attemptId from before the automatic retry cannot re-trigger it", async () => {
  let calls = 0;
  const { coordinator: subject, fake } = coordinator(async () => {
    calls += 1;
    throw ioError();
  });

  await subject.start();
  const staleId = subject.snapshot.attemptId;

  await fake.runPending();
  // 自动重试轮换了 attemptId，并再次失败，于是又排了一次。
  assert.equal(calls, 2);
  assert.notEqual(subject.snapshot.attemptId, staleId, "each attempt rotates its id");
  const armed = fake.pending().length;

  // 一个携带旧 attemptId 的迟到控制消息不能推进任何东西。
  await subject.retry(staleId);
  assert.equal(calls, 2, "a stale control message is not an execution");
  assert.ok(
    fake.pending().length >= armed,
    "the pending automatic retry is not stranded by the stale message either",
  );
});
