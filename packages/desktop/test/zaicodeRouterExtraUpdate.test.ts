// The 9router_extra upgrade button.
//
// This was a hardcoded absolute path to one developer's checkout, so every
// installer named a stranger's disk. The privacy repair removed it -- and, in
// the first attempt, removed the capability with it: the path became an
// environment variable only, so the operator's own update button silently
// disappeared. These tests pin the repair of that repair: the path is machine
// configuration, and the feature still works without an environment variable.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  describeMissingZaicodeRouterExtraUpdateScript,
  resolveZaicodeRouterExtraUpdateScript,
} from "../src/main/zaicodeRouterExtraUpdate.js";

const exists = (path: string) => path === "C:\\tools\\9router_extra\\apply-update.ps1";
const sources = (overrides: Partial<Parameters<typeof resolveZaicodeRouterExtraUpdateScript>[0]> = {}) => ({
  envValue: undefined,
  configured: "C:\\tools\\9router_extra\\apply-update.ps1",
  exists,
  ...overrides,
});

test("a script chosen on this machine runs without any environment variable", () => {
  assert.equal(
    resolveZaicodeRouterExtraUpdateScript(sources()),
    "C:\\tools\\9router_extra\\apply-update.ps1",
    "configuration alone must be enough -- the env var is an override, not a requirement",
  );
});

test("the environment override wins over the stored path", () => {
  const portable = "D:\\portable\\apply-update.ps1";
  assert.equal(
    resolveZaicodeRouterExtraUpdateScript(sources({ envValue: portable, exists: (p) => p === portable })),
    portable,
  );
});

test("nothing configured means no script, not a broken one", () => {
  assert.equal(resolveZaicodeRouterExtraUpdateScript(sources({ configured: null })), null);
  assert.match(
    describeMissingZaicodeRouterExtraUpdateScript(sources({ configured: null })),
    /Choose the 9router_extra/,
    "the first-time message is a setup hint",
  );
});

test("a configured path that no longer exists is reported verbatim", () => {
  const gone = "C:\\moved\\apply-update.ps1";
  assert.equal(resolveZaicodeRouterExtraUpdateScript(sources({ configured: gone })), null);
  assert.equal(
    describeMissingZaicodeRouterExtraUpdateScript(sources({ configured: gone })),
    `Not found: ${gone}`,
    "a path the operator set is shown so they can fix it",
  );
});

test("blank configuration never resolves to a script", () => {
  for (const blank of ["", "   ", "\t"]) {
    assert.equal(resolveZaicodeRouterExtraUpdateScript(sources({ configured: blank })), null);
  }
});

test("a blank override falls through to the configured path instead of disabling it", () => {
  // An unset or empty environment variable is the normal case on a normal
  // install; it must not make the operator's chosen script disappear.
  assert.equal(
    resolveZaicodeRouterExtraUpdateScript(sources({ envValue: "   " })),
    "C:\\tools\\9router_extra\\apply-update.ps1",
  );
  assert.equal(resolveZaicodeRouterExtraUpdateScript(sources({ envValue: "", configured: null })), null);
});

test("the module can read a script from machine config, never from a product constant", () => {
  const router = readFileSync(join(import.meta.dirname, "../src/main/zaicodeRouter.ts"), "utf8");
  assert.match(router, /readZaicodeRouterExtraUpdateScript\(\)/, "the path comes from this machine's config");
  assert.doesNotMatch(
    router,
    /V:\\\\___VAC|C:\\\\Users/i,
    "no absolute operator checkout survives in the router module",
  );
});

test("the configured path is stored beside the router mode, in userData", () => {
  const host = readFileSync(join(import.meta.dirname, "../src/main/zaicodeRouterHost.ts"), "utf8");
  const setterAt = host.indexOf("export function setZaicodeRouterExtraUpdateScript");
  assert.ok(setterAt > 0, "the host owns the writer for the configured path");
  const body = host.slice(setterAt, host.indexOf("\n}\n", setterAt));
  assert.match(body, /configPath\(\)/, "it writes the router host config");
  assert.doesNotMatch(body, /resolve\(|\bcwd\(|__dirname/, "it resolves no repository path");
});
