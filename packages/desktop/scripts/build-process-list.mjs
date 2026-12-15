// T-852 (X-2 §12, T818-W6): the native process-table reader. The services package uses it in place of a
// PowerShell/CIM read (650 ms on an idle machine, over its 2.5 s budget under load) and falls back to that
// read when the helper is missing, so a machine without the Rust toolchain still builds a working app.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const crate = join(root, "native/process-list");
const output = join(root, "bundled-tools/zaicode-process-list.exe");
const cargo = process.env.ZCODE_CARGO_PATH || "cargo";
try {
  execFileSync(
    cargo,
    ["build", "--release", "--locked", "--quiet", "--manifest-path", join(crate, "Cargo.toml")],
    {
      cwd: crate,
      windowsHide: true,
      stdio: "inherit",
    },
  );
} catch (error) {
  if (process.env.ZCODE_REQUIRE_PROCESS_LIST === "1") throw error;
  console.warn(
    `[build-process-list] skipped (${error.code ?? error.message}); the app reads the process table with PowerShell/CIM`,
  );
}
const built = join(crate, "target/release/zaicode-process-list.exe");
if (existsSync(built)) {
  mkdirSync(join(root, "bundled-tools"), { recursive: true });
  copyFileSync(built, output);
}
