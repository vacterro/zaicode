import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DatabaseStartupState } from "@zcode/shared";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { GlobalDatabaseStartupLoading } from "../src/root/GlobalDatabaseStartupLoading.js";
import { zaicodeStartupNeedsOperator } from "../src/zaicode/zaicodeStartupReady.js";

/**
 * Cold first start: a preparation worker that is alive but silent past its
 * soft deadline is shown as "still preparing" with elapsed time, not hidden
 * behind the silent splash and not shown as a failure; a status timeout offers
 * Retry (the coordinator also retries on its own).
 */

const base: DatabaseStartupState = {
  schemaVersion: 1,
  startupId: "s",
  attemptId: "a",
  sequence: 3,
  startedAt: 1_000,
  updatedAt: 40_000,
  phase: "preparing_host_storage",
  databasePhase: "checking",
  disk: [],
};

function render(state: DatabaseStartupState): string {
  return renderToStaticMarkup(
    createElement(ZCodeIntlProvider, {
      initialLocale: "en-US",
      children: createElement(GlobalDatabaseStartupLoading, {
        state,
        onRetry: () => {},
        onCopy: async () => {},
        onExit: () => {},
      }),
    }),
  );
}

test("a quiet start stays on the silent splash", () => {
  const html = render(base);
  assert.match(html, /data-testid="database-startup-silent"/);
  assert.equal(zaicodeStartupNeedsOperator(base), false);
});

test("a slow start is visible, says it is still working, and is not a failure", () => {
  const state = { ...base, slowSince: 31_000 };
  const html = render(state);
  assert.match(html, /data-testid="database-startup-status"/);
  assert.match(html, /data-slow="true"/);
  assert.match(html, /Still preparing local data/);
  assert.match(html, /no need to reopen it/);
  assert.doesNotMatch(html, /role="alert"/);
  assert.doesNotMatch(html, /database-startup-retry/);
  assert.equal(zaicodeStartupNeedsOperator(state), true);
});

test("a status timeout is a failure with a Retry button", () => {
  const html = render({
    ...base,
    phase: "failed",
    failedPhase: "preparing_host_storage",
    errorCode: "startup_status_timeout",
  });
  assert.match(html, /data-error-code="startup_status_timeout"/);
  assert.match(html, /data-testid="database-startup-retry"/);
  assert.match(html, /retries automatically/);
});

test("a migration screen keeps its own label when it is also slow", () => {
  const html = render({
    ...base,
    slowSince: 31_000,
    migration: { kind: "initialize", executedCount: 0, committedCount: 0 },
  });
  assert.match(html, /Initializing local data/);
  assert.match(html, /no need to reopen it/);
});
