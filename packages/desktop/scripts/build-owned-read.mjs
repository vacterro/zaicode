import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const csc = process.env.ZCODE_CSC_PATH || join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
mkdirSync(join(root, "bundled-tools"), { recursive: true });
execFileSync(csc, [
  "/nologo", "/optimize+", "/platform:anycpu", "/target:exe",
  "/out:" + join(root, "bundled-tools/owned-read.exe"), join(root, "native/owned-read/OwnedRead.cs"),
], { cwd: root, windowsHide: true, stdio: "inherit" });

