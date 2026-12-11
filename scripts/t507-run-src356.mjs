// Runs the SRC-356 protocol acceptance suite from the UI package and forwards
// the exit code unchanged. Works in the engine's disposable copy: the runner
// links the toolchain's node_modules beside the measured tree, tsx comes from
// that toolchain and workspace packages resolve inside the measured copy.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const zcode = path.resolve(here, "..");
const toolchain =
  process.env.T507_TOOLCHAIN_ZCODE ||
  path.resolve("V:/___VAC/__K/__CODE/_AI_STUFF_AGENTIC/_ZAICODE/zcode");
const modules = path.join(toolchain, "node_modules");
const link = path.join(zcode, "node_modules");
if (!fs.existsSync(link)) {
  fs.symlinkSync(modules, link, "junction");
}
const tsxLoader = pathToFileURL(path.join(modules, "tsx", "dist", "loader.mjs")).href;
const aliasLoader = pathToFileURL(path.join(here, "t507-regression-loader.mjs")).href;
const ui = path.join(zcode, "packages", "ui");

const result = spawnSync(
  process.execPath,
  [
    "--import",
    tsxLoader,
    "--import",
    aliasLoader,
    "--test",
    "--test-reporter=tap",
    "test/zaicodeSrc356ProtocolSubscriptionRecovery.test.ts",
  ],
  { cwd: ui, stdio: "inherit", env: { ...process.env, T507_TOOLCHAIN_ZCODE: toolchain } },
);
if (result.error) {
  console.error(String(result.error));
  process.exit(127);
}
process.exit(result.status ?? 1);
