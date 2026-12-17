import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  HostOutboxReadModel,
  ZAICODE_HOST_OUTBOX_MISSING_RECHECK_MS,
} from "../src/zaicode/zaicodeHostOutbox.js";

/**
 * SRC-610:R009 (performance audit H3): a project with no `.saipen/` or no
 * `subs/` was read, failed with ENOENT and was read again on every tick. The
 * day log of 2026-12-12 held 2,225 failed `file.readdir` calls on
 * `.saipen/extensions/subs` and 719 failed STATE.md reads.
 */

function missingSubsRoot() {
  let readdirs = 0;
  let present = false;
  return {
    get readdirs() {
      return readdirs;
    },
    create() {
      present = true;
    },
    readdir: async () => {
      readdirs += 1;
      if (!present) throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      return [];
    },
    readTextFile: async () => {
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    },
  };
}

function clockAt(start: number) {
  let now = start;
  return {
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("an absent subs root is listed once per backoff window, not once per sweep", async () => {
  const files = missingSubsRoot();
  const clock = clockAt(1_000_000);
  const model = new HostOutboxReadModel("/workspace", files as never, clock);

  const first = await model.readOnce();
  assert.equal(first.readError, undefined, "absence is not a read error");
  assert.equal(files.readdirs, 1);

  // A 15 s Host sweep cadence: three more sweeps inside the window read nothing.
  for (let sweep = 0; sweep < 3; sweep += 1) {
    clock.advance(15_000);
    const again = await model.readOnce();
    assert.equal(again, first, "the cached absent snapshot is answered");
  }
  assert.equal(files.readdirs, 1);

  // The window ends: the root is listed again, and a newly created one is seen.
  files.create();
  clock.advance(ZAICODE_HOST_OUTBOX_MISSING_RECHECK_MS);
  const found = await model.readOnce();
  assert.equal(files.readdirs, 2);
  assert.deepEqual(found.packages, []);
  assert.equal(found.readError, undefined);
});

test("a permission failure is not cached as absence", async () => {
  let readdirs = 0;
  const clock = clockAt(5_000);
  const model = new HostOutboxReadModel(
    "/workspace",
    {
      readdir: async () => {
        readdirs += 1;
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
      readTextFile: async () => ({ content: "", totalBytes: 0 }),
    } as never,
    clock,
  );
  const first = await model.readOnce();
  assert.match(first.readError ?? "", /EACCES/);
  clock.advance(1_000);
  await model.readOnce();
  assert.equal(readdirs, 2, "an unreadable root is retried on the next sweep");
});

test("the renderer pollers back off on absence and keep their live cadence otherwise", () => {
  const outbox = readFileSync(new URL("../src/zaicode/useZaicodeSubOutbox.ts", import.meta.url), "utf8");
  assert.match(outbox, /export const ZAICODE_SUB_OUTBOX_MISSING_POLL_MS = 60_000;/);
  assert.match(outbox, /if \(isMissing\(error\)\) \{\s*this\.emit\(null\);\s*delay = ZAICODE_SUB_OUTBOX_MISSING_POLL_MS;/);
  assert.match(outbox, /this\.schedule\(delay\);/);

  const saipen = readFileSync(new URL("../src/zaicode/zaicodeSaipen.ts", import.meta.url), "utf8");
  assert.match(saipen, /export const ZAICODE_SAIPEN_MISSING_POLL_MS = 60_000;/);
  // No store: the host answers neither a snapshot nor a reason; ask again in a minute.
  assert.match(
    saipen,
    /\} else \{\s*this\.lastReadAt = -1;\s*if \(this\.snapshot !== null\) this\.emit\(null\);\s*delay = ZAICODE_SAIPEN_MISSING_POLL_MS;/,
  );
  assert.match(saipen, /delay = READ_ERROR_POLL_MS;/);
  assert.match(saipen, /const POLL_MS = 3000;/, "a live project keeps its 3 s cadence");
});
