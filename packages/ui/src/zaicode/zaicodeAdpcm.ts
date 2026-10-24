/**
 * IMA ADPCM (WAV format 0x0011) to 16-bit PCM (T-416).
 *
 * The operator's own library contains WAVs in this format -- they came from a game's sound bank, not from an
 * audio editor -- and Chromium's `decodeAudioData` refuses format 0x0011 outright. Before this module such a
 * file resolved, hashed and even previewed as "found", then played silence: the cue was configured, the bytes
 * were the right ones, and the operator heard nothing.
 *
 * Only the parts a WAV needs are handled: RIFF/WAVE, one fmt chunk with format 0x0011, and a data chunk holding
 * standard 4-bit IMA blocks. Anything unexpected answers null, and the caller keeps its original decoder error
 * rather than playing a guess. The output is a plain PCM WAV of the same rate, channels and duration.
 */

const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107,
  118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
  6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

interface Chunk {
  id: string;
  offset: number;
  size: number;
}

function fourCc(view: DataView, at: number): string {
  return String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
}

function chunks(view: DataView): Chunk[] {
  const found: Chunk[] = [];
  let at = 12;
  while (at + 8 <= view.byteLength) {
    const id = fourCc(view, at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body + size > view.byteLength) break;
    found.push({ id, offset: body, size });
    // Chunks are word aligned: an odd size is followed by one pad byte.
    at = body + size + (size % 2);
  }
  return found;
}

/** One IMA block's samples for one channel, appended to `out`. */
function decodeBlock(view: DataView, at: number, blockSize: number, channel: number, channels: number, out: number[]): void {
  const header = channel * 4;
  const predictor = view.getInt16(at + header, true);
  const index = view.getUint8(at + header + 2);
  if (index > 88) return;
  let stepIndex = index;
  let sample = predictor;
  out.push(sample);
  // 4 bytes of header per channel, then the 4-bit codes, which alternate between the channels.
  const start = at + channels * 4;
  const bytes = Math.min(blockSize - channels * 4, at + blockSize - start);
  for (let byteAt = 0; byteAt < bytes; byteAt += 1) {
    const byte = view.getUint8(start + byteAt);
    for (let half = 0; half < 2; half += 1) {
      // Even codes belong to channel 0, odd codes to channel 1, in interleaved stereo blocks.
      if (channels > 1 && (byteAt * 2 + half) % channels !== channel) continue;
      const code = half === 0 ? byte & 0x0f : (byte >> 4) & 0x0f;
      const step = IMA_STEP_TABLE[stepIndex]!;
      let delta = step >> 3;
      if (code & 1) delta += step >> 2;
      if (code & 2) delta += step >> 1;
      if (code & 4) delta += step;
      sample = (code & 8 ? sample - delta : sample + delta) | 0;
      sample = Math.max(-32768, Math.min(32767, sample));
      stepIndex = Math.max(0, Math.min(88, stepIndex + IMA_INDEX_TABLE[code]!));
      out.push(sample);
    }
  }
}

/** A 16-bit PCM WAVE around the samples. */
function wrapPcm(samples: readonly number[], rate: number, channels: number): ArrayBuffer {
  const bytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + bytes);
  const view = new DataView(buffer);
  const ascii = (at: number, text: string) => {
    for (let index = 0; index < 4; index += 1) view.setUint8(at + index, text.charCodeAt(index));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + bytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, bytes, true);
  for (let index = 0; index < samples.length; index += 1) view.setInt16(44 + index * 2, samples[index]!, true);
  return buffer;
}

/**
 * The same audio as 16-bit PCM, or null when the bytes are not an IMA ADPCM WAVE. Pure: no audio context, no DOM,
 * so the conversion is unit-tested on real files.
 */
export function expandZaicodeAdpcmWav(input: ArrayBuffer): ArrayBuffer | null {
  if (input.byteLength < 20) return null;
  const view = new DataView(input);
  if (fourCc(view, 0) !== "RIFF" || fourCc(view, 8) !== "WAVE") return null;
  const parts = chunks(view);
  const fmt = parts.find((part) => part.id === "fmt ");
  const data = parts.find((part) => part.id === "data");
  if (!fmt || !data || fmt.size < 20) return null;
  const format = view.getUint16(fmt.offset, true);
  if (format !== 0x0011) return null;
  const channels = view.getUint16(fmt.offset + 2, true);
  const rate = view.getUint32(fmt.offset + 4, true);
  const blockSize = view.getUint16(fmt.offset + 12, true);
  const bits = view.getUint16(fmt.offset + 14, true);
  // Stereo IMA needs an even block so its codes can alternate; anything else is not a file this decoder knows.
  if (channels < 1 || channels > 2 || bits !== 4 || blockSize < channels * 4 || rate === 0) return null;
  if (channels === 2 && blockSize % 2 !== 0) return null;

  const perChannel: number[][] = Array.from({ length: channels }, () => []);
  for (let at = data.offset; at + blockSize <= data.offset + data.size; at += blockSize) {
    for (let channel = 0; channel < channels; channel += 1) {
      decodeBlock(view, at, blockSize, channel, channels, perChannel[channel]!);
    }
  }
  const frames = Math.min(...perChannel.map((samples) => samples.length));
  if (frames === 0) return null;
  const interleaved: number[] = [];
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) interleaved.push(perChannel[channel]![frame]!);
  }
  return wrapPcm(interleaved, rate, channels);
}
