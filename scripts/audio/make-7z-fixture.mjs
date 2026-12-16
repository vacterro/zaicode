/**
 * Build a tiny NSIS-shaped fixture for the installer gate's red controls.
 *
 * A real Windows installer is an NSIS stub with a 7z archive appended. The gate
 * does not care about the stub: it finds the 7z signature and extracts
 * `resources/app.asar` from it. This helper produces exactly that shape, with
 * either a clean asar or one carrying audio the source tree does not own.
 *
 * Synthetic bytes only. Nothing here is copied from a real installer or from
 * the operator's library.
 *
 * Usage:
 *   node scripts/audio/make-7z-fixture.mjs --out <file.exe> [--leak]
 */
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function arg(name, fallback = null) {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
}

/** A minimal stored asar: header, padding, data region. */
function asarBuffer(entries) {
  const files = {};
  const chunks = [];
  let offset = 0;
  for (const { logicalPath, data } of entries) {
    const parts = logicalPath.split("/");
    let node = files;
    for (const part of parts.slice(0, -1)) {
      node[part] ??= { files: {} };
      node = node[part].files;
    }
    node[parts.at(-1)] = { size: data.length, offset };
    offset += data.length;
    chunks.push(data);
  }
  const headerJson = Buffer.from(JSON.stringify({ files }), "utf8");
  const dataStart = 16 + headerJson.length + ((4 - ((16 + headerJson.length) % 4)) % 4);
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(dataStart - 8, 4);
  head.writeUInt32LE(dataStart - 12, 8);
  head.writeUInt32LE(headerJson.length, 12);
  return Buffer.concat([head, headerJson, Buffer.alloc(dataStart - 16 - headerJson.length), ...chunks]);
}

/** A WAV header plus a pattern no generator produces. */
function wav(seed) {
  const data = Buffer.alloc(48);
  data.write("RIFF", 0, "ascii");
  data.writeUInt32LE(40, 4);
  data.write("WAVEfmt ", 8, "ascii");
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(8000, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write("data", 36, "ascii");
  data.writeUInt32LE(16, 40);
  for (let i = 44; i < data.length; i += 1) data[i] = (i * 41 + seed) & 0xff;
  return data;
}

const out = arg("--out");
if (!out) {
  console.error("usage: make-7z-fixture.mjs --out <file.exe> [--leak]");
  process.exit(2);
}

const entry = process.argv.includes("--leak") ? "packages/desktop/leaked.wav" : "packages/desktop/kept.wav";
const asar = join(tmpdir(), `t416-fixture-${process.pid}.asar`);
writeFileSync(asar, asarBuffer([{ logicalPath: entry, data: wav(7) }]));

// py7zr is the only 7z writer on this machine; the gate uses the same tool to
// read, so a fixture written any other way would not test the real path.
const written = spawnSync(
  process.env.PYTHON ?? "python",
  [
    "-c",
    [
      "import sys, py7zr, os",
      "src, dst = sys.argv[1], sys.argv[2]",
      "pack = dst + '.7z'",
      "with py7zr.SevenZipFile(pack, 'w') as z:",
      "    z.write(src, 'resources/app.asar')",
      "stub = b'MZ' + b'\\x00' * 8192",
      "open(dst, 'wb').write(stub + open(pack, 'rb').read())",
      "os.remove(pack)",
    ].join("\n"),
    asar,
    out,
  ],
  { encoding: "utf8" },
);
rmSync(asar, { force: true });
if (written.status !== 0) {
  console.error(written.stderr || `fixture writer exited ${written.status}`);
  process.exit(2);
}
console.log(`wrote ${out}`);
