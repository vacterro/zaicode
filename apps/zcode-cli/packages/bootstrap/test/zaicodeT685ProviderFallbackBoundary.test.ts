import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/** T-685 §9: stale-provider recovery must not violate an explicit Director selection. */
function source(rel: string): string {
  return readFileSync(join(import.meta.dirname, "../src/app", rel), "utf8");
}

test("T-685 §9: fallback is limited to provider-not-found and reports both identities", () => {
  const runtime = source("provider-registry-model-runtime.ts");
  assert.match(runtime, /validation\.code === "provider-not-found"/);
  assert.match(runtime, /this\.#onSubstitute\?\.\(requested, completed\)/);
  assert.doesNotMatch(runtime, /validation\.ok \|\|/);
});

test("T-685 §9: substituted model is reported to durable structured logging", () => {
  const app = source("create-app.ts");
  assert.match(app, /event: "model\.selection\.substituted"/);
  assert.match(app, /requestedProvider: requested\.providerId/);
  assert.match(app, /providerId: used\.providerId/);
});
