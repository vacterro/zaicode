import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { expandZaicodeAdpcmWav } from "../src/zaicode/zaicodeAdpcm.js";

/**
 * T-416: the operator's own library holds IMA ADPCM WAVs, which Chromium's decoder refuses. These tests run the
 * expander on the restored file itself -- not a fixture this change generated -- so a decoder that is wrong in
 * an audible way cannot pass by agreeing with itself.
 */

const SOUNDS = "V:/___VAC/__K/__CODE/_AI_STUFF_AGENTIC/_ZAICODE/customization/sounds";

function header(bytes: Buffer) {
  return {
    riff: bytes.subarray(0, 4).toString("ascii"),
    wave: bytes.subarray(8, 12).toString("ascii"),
    format: bytes.readUInt16LE(20),
    channels: bytes.readUInt16LE(22),
    rate: bytes.readUInt32LE(24),
    bits: bytes.readUInt16LE(34),
    dataBytes: bytes.readUInt32LE(40),
  };
}

test("T-416: the operator's ADPCM file expands to PCM of the same rate and duration", () => {
  const original = readFileSync(join(SOUNDS, "HORSE00.wav"));
  assert.equal(original.readUInt16LE(20), 0x0011, "the restored original is IMA ADPCM");

  const pcm = expandZaicodeAdpcmWav(original.buffer.slice(original.byteOffset, original.byteOffset + original.byteLength));
  assert.ok(pcm, "IMA ADPCM is expanded rather than refused");
  const out = header(Buffer.from(pcm));
  assert.equal(out.riff, "RIFF");
  assert.equal(out.wave, "WAVE");
  assert.equal(out.format, 1, "the output is plain PCM");
  assert.equal(out.channels, 1);
  assert.equal(out.rate, 22_050);
  assert.equal(out.bits, 16);
  assert.equal(out.dataBytes, pcm.byteLength - 44);

  // 5392 bytes at blockAlign 512: 10 blocks, each 4 header bytes then 508 bytes of nibbles = 1016 samples,
  // plus the initial sample per block.
  const samples = out.dataBytes / 2;
  const seconds = samples / out.rate;
  assert.ok(seconds > 0.4 && seconds < 0.5, `duration should match the original file, got ${seconds.toFixed(3)}s`);
});

test("T-416: a PCM WAV is left alone, so the expander never rewrites what the decoder accepts", () => {
  const pcmFile = readFileSync(join(SOUNDS, "tick_on.wav"));
  const result = expandZaicodeAdpcmWav(pcmFile.buffer.slice(pcmFile.byteOffset, pcmFile.byteOffset + pcmFile.byteLength));
  assert.equal(result, null);
});

test("T-416: bytes that are not a WAVE answer null instead of a guessed sound", () => {
  assert.equal(expandZaicodeAdpcmWav(new ArrayBuffer(8)), null);
  const notRiff = new TextEncoder().encode("ID3\u0004 this is not a wave file at all").buffer;
  assert.equal(expandZaicodeAdpcmWav(notRiff), null);
  // A RIFF/WAVE header whose fmt chunk says PCM is not this decoder's business either.
  const truncated = new Uint8Array(16);
  truncated.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  truncated.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  assert.equal(expandZaicodeAdpcmWav(truncated.buffer), null);
});
