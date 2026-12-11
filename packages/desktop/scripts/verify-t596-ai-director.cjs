// T-596 packaged structural verification only: Director markers in app.asar.
//
//   node packages/desktop/scripts/verify-t596-ai-director.cjs [ZAICODE.exe] [--receipt FILE]
//
// This reads only the named packaged executable and its compiled app.asar.
// It is not an interactive E2E, does not run a campaign, and does not prove
// model routing, remediation, or restart recovery.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const asar = require("@electron/asar");

function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"),
);
const resources = path.join(path.dirname(executablePath), "resources");
const asarPath = path.join(resources, "app.asar");
const buildMetaPath = path.join(resources, "build-meta.json");
const receiptPath = option("--receipt") ?? path.join(path.dirname(executablePath), "t596-ai-director-structure.json");
const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, detail: error.message });
  }
}

const rendererAssets = [];
if (fs.existsSync(asarPath)) {
  for (const entry of asar.listPackage(asarPath)) {
    const normalized = entry.replace(/\\/g, "/");
    if (!normalized.includes("out/renderer/") || !/\.js$/i.test(normalized)) continue;
    // `@electron/asar` resolves archive keys with `path.sep` and rejects a
    // leading separator, so the listing entry must be converted to the host
    // separator (it is `\\`-separated on Windows, `/`-separated elsewhere)
    // and have its root slash stripped before extraction.
    const archiveKey = entry.replace(/^[\\/]+/, "").split(/[\\/]+/).join(path.sep);
    rendererAssets.push({
      path: normalized,
      text: asar.extractFile(asarPath, archiveKey).toString("utf8"),
    });
  }
}
const packagedHas = (text) => rendererAssets.some((asset) => asset.text.includes(text));

check("named Windows executable, app.asar, and build identity exist", () => {
  assert.ok(fs.existsSync(executablePath), `missing executable: ${executablePath}`);
  assert.ok(fs.existsSync(asarPath), `missing archive: ${asarPath}`);
  assert.ok(fs.existsSync(buildMetaPath), `missing build identity: ${buildMetaPath}`);
});

check("AI DIRECTOR label and route are in compiled renderer assets", () => {
  assert.ok(packagedHas("AI DIRECTOR"), "compiled renderer has the sidebar label");
  assert.ok(packagedHas("ai-director"), "compiled renderer has the Director route");
});

check("Director control markers are in compiled renderer assets", () => {
  for (const marker of [
    "ai-director-start",
    "ai-director-pause",
    "ai-director-resume",
    "ai-director-stop",
    "ai-director-off",
    "ai-director-dashboard",
    "ai-director-report",
  ]) {
    assert.ok(packagedHas(marker), `missing packaged marker: ${marker}`);
  }
});

const pass = results.every((result) => result.ok);
const receipt = {
  ticket: "T-596",
  category: "packaged structural verification only; not interactive E2E",
  executablePath,
  executableSha256: fs.existsSync(executablePath)
    ? crypto.createHash("sha256").update(fs.readFileSync(executablePath)).digest("hex")
    : null,
  appAsarPath: asarPath,
  appAsarSha256: fs.existsSync(asarPath)
    ? crypto.createHash("sha256").update(fs.readFileSync(asarPath)).digest("hex")
    : null,
  buildMeta: fs.existsSync(buildMetaPath) ? JSON.parse(fs.readFileSync(buildMetaPath, "utf8")) : null,
  rendererAssetCount: rendererAssets.length,
  pass,
  results,
  note: "Reads compiled app.asar only. Interactive controlled fixture acceptance is verify-t597-ai-director-e2e.cjs.",
  at: new Date().toISOString(),
};
fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt, null, 2));
process.exit(pass ? 0 : 1);
