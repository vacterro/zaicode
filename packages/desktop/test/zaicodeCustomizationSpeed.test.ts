import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  listZaicodeCustomSounds,
  zaicodeCustomizationInfo,
} from "../src/main/zaicodeCustomization.js";

function makeMinimalPcmWav(durationSamples = 2205): Buffer {
  const dataBytes = durationSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(22050, 24);
  buf.writeUInt32LE(44100, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

test("listZaicodeCustomSounds caps synchronous cold header reads, indexes in background, and persists cache across restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-sound-cache-"));
  const info = zaicodeCustomizationInfo(root, "env-dir");
  const cachePath = join(root, "cache", "zaicode-sound-lengths.json");
  try {
    mkdirSync(info.soundsDir, { recursive: true });
    const wav = makeMinimalPcmWav(2205);
    for (let i = 0; i < 40; i++) {
      writeFileSync(join(info.soundsDir, `tone-${String(i).padStart(3, "0")}.wav`), wav);
    }

    let bgFinished = false;
    const donePromise = new Promise<void>((resolve) => {
      void listZaicodeCustomSounds(info, {
        cachePath,
        maxUncachedHeaderReads: 8,
        onBackgroundIndexed: () => {
          bgFinished = true;
          resolve();
        },
      }).then((first) => {
        assert.equal(first.sounds.length, 40, "returns full file list immediately");
        const indexedNow = first.sounds.filter((s) => s.seconds >= 0).length;
        assert.ok(indexedNow <= 16, `capped synchronous header reads (got ${indexedNow})`);
      });
    });

    await donePromise;
    assert.equal(bgFinished, true);
    assert.equal(existsSync(cachePath), true, "persisted duration cache written to disk");

    // Second call hits 100% cache immediately with zero uncached entries.
    const warm = await listZaicodeCustomSounds(info, { cachePath, maxUncachedHeaderReads: 0 });
    assert.equal(warm.sounds.length, 40);
    assert.equal(
      warm.sounds.every((s) => s.seconds > 0),
      true,
      "every sound duration served from persisted cache",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
