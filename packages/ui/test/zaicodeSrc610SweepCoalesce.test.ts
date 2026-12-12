import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createZaicodeFrameCoalescer } from "../src/zaicode/zaicodeFrameCoalescer.js";

// SRC-610:R015 (audit H9): a burst of store writes inside one frame costs one sweep.

function manualFrames() {
  const queue = new Map<number, () => void>();
  let next = 1;
  return {
    schedule(run: () => void) {
      const id = next++;
      queue.set(id, run);
      return id;
    },
    cancel(handle: unknown) {
      queue.delete(handle as number);
    },
    flush() {
      const runs = [...queue.values()];
      queue.clear();
      for (const run of runs) run();
    },
    get size() {
      return queue.size;
    },
  };
}

test("SRC-610:R015 many requests before a frame run the sweep once", () => {
  const frames = manualFrames();
  let sweeps = 0;
  const coalesced = createZaicodeFrameCoalescer(() => { sweeps += 1; }, frames.schedule, frames.cancel);
  for (let i = 0; i < 25; i += 1) coalesced.request();
  assert.equal(sweeps, 0, "no sweep runs synchronously inside a store write");
  assert.equal(frames.size, 1, "one frame is booked for the whole burst");
  frames.flush();
  assert.equal(sweeps, 1);
  coalesced.request();
  frames.flush();
  assert.equal(sweeps, 2, "a request after the frame books the next one");
});

test("SRC-610:R015 dispose drops a pending sweep", () => {
  const frames = manualFrames();
  let sweeps = 0;
  const coalesced = createZaicodeFrameCoalescer(() => { sweeps += 1; }, frames.schedule, frames.cancel);
  coalesced.request();
  coalesced.dispose();
  frames.flush();
  coalesced.request();
  frames.flush();
  assert.equal(sweeps, 0);
});

test("SRC-610:R015 default scheduler runs once even when both the frame and the timeout fire", async () => {
  let sweeps = 0;
  const coalesced = createZaicodeFrameCoalescer(() => { sweeps += 1; });
  coalesced.request();
  coalesced.request();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(sweeps, 1);
  coalesced.dispose();
});

test("SRC-610:R015 both retry watchers subscribe stores through the coalescer", () => {
  for (const file of ["zaicodeTurnRetryWatch.ts", "zaicodeQueueRetryWatch.ts"]) {
    const source = readFileSync(new URL(`../src/zaicode/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /\.subscribe\(sweep\)/, `${file} still sweeps synchronously per store write`);
    assert.match(source, /createZaicodeFrameCoalescer\(sweep\)/, file);
    assert.match(source, /coalesced\.dispose\(\)/, file);
    assert.doesNotMatch(source, /previous\.halted\) sweep\(\)/, file);
  }
});
