import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectBareImportRoots,
  findMissingPackagedRuntimeImports,
  packageRootOf,
} from "../scripts/packaged-runtime-imports.mjs";

// A package the node bundles import but app.asar lacks resolves on the build
// machine (Node walks up into the workspace node_modules) and crashes the
// installed app at startup. The gate must name it from the built output alone.

test("packageRootOf keeps the package, drops subpaths, builtins and relative paths", () => {
  assert.equal(packageRootOf("zod"), "zod");
  assert.equal(packageRootOf("zod/v4"), "zod");
  assert.equal(packageRootOf("@opentelemetry/api-logs"), "@opentelemetry/api-logs");
  assert.equal(packageRootOf("@opentelemetry/api-logs/build/x.js"), "@opentelemetry/api-logs");
  assert.equal(packageRootOf("node:fs"), null);
  assert.equal(packageRootOf("fs"), null);
  assert.equal(packageRootOf("fs/promises"), null);
  assert.equal(packageRootOf("${dynamic}"), null);
});

test("collectBareImportRoots reads minified ESM, dynamic import and require forms", () => {
  const roots = collectBareImportRoots(
    'import{z as a}from"zod";import"side-effect";const b=await import("croner");' +
      "const c=require('smol-toml');import d from \"./local.js\";import e from \"node:path\";" +
      'export{x}from"@scope/pkg/sub";',
  );
  assert.deepEqual([...roots].sort(), ["@scope/pkg", "croner", "side-effect", "smol-toml", "zod"]);
});

test("findMissingPackagedRuntimeImports names packages the asar does not ship", () => {
  const outDir = mkdtempSync(join(tmpdir(), "packaged-imports-"));
  try {
    mkdirSync(join(outDir, "main"), { recursive: true });
    mkdirSync(join(outDir, "host"), { recursive: true });
    mkdirSync(join(outDir, "renderer"), { recursive: true });
    writeFileSync(join(outDir, "main", "chunk-A.js"), 'import{z}from"zod";import{app}from"electron";import"undici";');
    writeFileSync(join(outDir, "host", "index.js"), 'import{Cron}from"croner";import{z}from"zod";');
    // The renderer is bundled for the browser; its imports are not node runtime imports.
    writeFileSync(join(outDir, "renderer", "index.js"), 'import"not-a-node-runtime-dep";');
    const missing = findMissingPackagedRuntimeImports({
      outDir,
      asarEntries: ["/node_modules/undici", "/node_modules/undici/package.json", "/out/main/chunk-A.js"],
    });
    assert.deepEqual(missing, [
      { packageName: "croner", files: ["host/index.js"] },
      { packageName: "zod", files: ["host/index.js", "main/chunk-A.js"] },
    ]);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("findMissingPackagedRuntimeImports passes when every import ships, scoped ones included", () => {
  const outDir = mkdtempSync(join(tmpdir(), "packaged-imports-"));
  try {
    mkdirSync(join(outDir, "scheduler"), { recursive: true });
    writeFileSync(join(outDir, "scheduler", "index.js"), 'import{a}from"@opentelemetry/api-logs";import"smol-toml";');
    const missing = findMissingPackagedRuntimeImports({
      outDir,
      asarEntries: ["/node_modules/@opentelemetry/api-logs/package.json", "/node_modules/smol-toml"],
    });
    assert.deepEqual(missing, []);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
