// Resolver for the T-507 regression pair.
//
// The engine runs each stage in a disposable copy that carries only the
// contract's context files. Workspace packages must come from the COPY (so the
// red substitution of snapshot.ts is what is measured); every other specifier
// resolves normally, through the node_modules junction the runner creates.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const measured = path.resolve(here, ".."); // zcode
const capture = process.env.T507_CAPTURE_LIST;

function note(url) {
  if (!capture || typeof url !== "string" || !url.startsWith("file:")) return;
  try {
    fs.appendFileSync(capture, `${url}\n`);
  } catch {
    // Capture is diagnostic only.
  }
}

function workspaceRoot(name) {
  for (const root of [
    path.join(measured, "packages", name),
    path.join(measured, "apps", "zcode-cli", "packages", name),
  ]) {
    if (fs.existsSync(path.join(root, "package.json"))) return root;
  }
  return null;
}

function exportTarget(root, subpath) {
  let target;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const value = (pkg.exports || {})[subpath ? `./${subpath}` : "."];
    target =
      typeof value === "string" ? value : value && (value.import || value.default || value.types);
  } catch {
    target = null;
  }
  if (typeof target === "string") return path.join(root, target);
  return path.join(root, subpath ? path.join("src", subpath, "index.ts") : "src/index.ts");
}

export async function resolve(specifier, context, nextResolve) {
  const workspace = /^@zcode\/([^/]+)(?:\/(.+))?$/.exec(specifier);
  if (workspace) {
    const root = workspaceRoot(workspace[1]);
    if (root) {
      const url = pathToFileURL(exportTarget(root, workspace[2])).href;
      note(url);
      return { url, shortCircuit: true };
    }
  }
  const result = await nextResolve(specifier, context);
  note(result.url);
  return result;
}
