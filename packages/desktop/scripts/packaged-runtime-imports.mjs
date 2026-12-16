// Packaged runtime imports gate.
//
// The node-side bundles (main, host, scheduler) keep every npm package as a bare
// import: the resolver plugin and tsup externalize what they do not inline, and
// electron-builder is trusted to ship it in app.asar. Inside the repository a
// missing package still resolves, because Node walks up out of app.asar into the
// workspace node_modules, so the package boots on the build machine and crashes
// everywhere else with ERR_MODULE_NOT_FOUND ("A JavaScript error occurred in the
// main process"). That is how zod, croner and smol-toml went missing unnoticed.
//
// This gate reads every bare import the built node bundles make and requires
// each package to be present in app.asar itself. The hand-kept runtime module
// list stays (it injects closures), but it is no longer the only line of defense.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";

/** Built output folders that run in Node inside Electron (not the renderer). */
export const PACKAGED_NODE_TARGETS = ["main", "host", "scheduler"];

/**
 * Bare imports a bundle may make without the package being in app.asar: Electron
 * itself, and optional imports a dependency probes inside try/catch. Each entry
 * must say why it may be absent.
 */
export const PACKAGED_OPTIONAL_IMPORTS = new Map([["electron", "provided by the Electron runtime"]]);

const BUILTINS = new Set(builtinModules);
const BARE_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s*)["']([^"'./#\s][^"'\s]*)["']/g;

/** `@scope/name/sub` -> `@scope/name`; `name/sub` -> `name`; anything else -> null. */
export function packageRootOf(specifier) {
  if (specifier.startsWith("node:")) return null;
  const parts = specifier.split("/");
  const root = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(root)) return null;
  if (BUILTINS.has(root) || BUILTINS.has(specifier)) return null;
  return root;
}

/** Package roots imported by one bundle's source text. */
export function collectBareImportRoots(source) {
  const roots = new Set();
  for (const match of source.matchAll(BARE_IMPORT)) {
    const root = packageRootOf(match[1]);
    if (root) roots.add(root);
  }
  return roots;
}

function listBundleFiles(directory) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    const path = join(directory, name);
    const info = statSync(path);
    if (info.isDirectory()) files.push(...listBundleFiles(path));
    else if (/\.(?:c|m)?js$/.test(name)) files.push(path);
  }
  return files;
}

/**
 * Packages the built node bundles import that app.asar does not contain.
 * `asarEntries` are app.asar paths normalized to forward slashes with a leading
 * slash (`/node_modules/zod/package.json`), as `parseAsarListWithPackState` gives.
 */
export function findMissingPackagedRuntimeImports({
  outDir,
  asarEntries,
  targets = PACKAGED_NODE_TARGETS,
  optional = PACKAGED_OPTIONAL_IMPORTS,
}) {
  const shipped = new Set();
  for (const entry of asarEntries) {
    const match = /^\/node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(entry);
    if (match) shipped.add(match[1]);
  }
  const missing = new Map();
  for (const target of targets) {
    for (const file of listBundleFiles(join(outDir, target))) {
      for (const root of collectBareImportRoots(readFileSync(file, "utf8"))) {
        if (shipped.has(root) || optional.has(root)) continue;
        if (!missing.has(root)) missing.set(root, []);
        missing.get(root).push(relative(outDir, file).replaceAll("\\", "/"));
      }
    }
  }
  return [...missing]
    .map(([packageName, files]) => ({ packageName, files: files.sort() }))
    .sort((a, b) => a.packageName.localeCompare(b.packageName));
}
