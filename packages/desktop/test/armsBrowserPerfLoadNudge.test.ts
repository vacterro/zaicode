import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

// Load armsBrowserPerfLoadNudge.ts with a mocked logger port
function loadNudgeModule(warnings: string[]) {
  const path = join(import.meta.dirname, "../src/main/armsBrowserPerfLoadNudge.ts");
  const source = readFileSync(path, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const ports: Record<string, unknown> = {
    "./logger.js": {
      logger: {
        warn: (...args: unknown[]) => {
          warnings.push(args.map((arg) => String(arg)).join(" "));
        },
      },
    },
  };
  const exports: Record<string, unknown> = {};
  runInNewContext(compiled, {
    exports,
    require: (id: string) => ports[id] ?? {},
    process: { env: { NODE_ENV: "test" } },
    setTimeout,
    console: { warn: () => {} },
  });
  return exports as {
    scheduleArmsBrowserPerfLoadNudge: (webContents: unknown) => void;
  };
}

// A webContents that runs the injected script for real in a throwaway context,
// with the RumSDK default present so the load dispatch path executes now.
function runScriptInPage(code: string, dispatchThrows: boolean): string[] {
  const pageWarnings: string[] = [];
  const dispatchEvent = () => {
    if (dispatchThrows) {
      throw new Error("dispatch failed");
    }
  };
  runInNewContext(code, {
    window: {
      dispatchEvent,
      addEventListener: () => {},
      RumSDK: { default: {} },
    },
    document: { readyState: "complete" },
    setTimeout: () => {},
    console: {
      warn: (...args: unknown[]) => {
        pageWarnings.push(args.map((arg) => String(arg)).join(" "));
      },
    },
    Event: class {},
  });
  return pageWarnings;
}

function scheduleAndExecute(
  schedule: (webContents: unknown) => void,
  dispatchThrows: boolean,
) {
  const injected: { code?: string; resolve?: () => void } = {};
  const handlers: Record<string, () => void> = {};
  schedule({
    isDestroyed: () => false,
    on: (event: string, handler: () => void) => {
      handlers[event] = handler;
    },
    executeJavaScript: (code: string) => {
      injected.code = code;
      return Promise.resolve();
    },
  });
  assert.ok(handlers["did-finish-load"], "nudge is scheduled on did-finish-load");
  handlers["did-finish-load"]();
  assert.ok(injected.code, "the nudge injects its script on did-finish-load");
  return runScriptInPage(injected.code, dispatchThrows);
}

test("T-528: a dispatch failure inside the injected script is observable", () => {
  const warnings: string[] = [];
  const { scheduleArmsBrowserPerfLoadNudge } = loadNudgeModule(warnings);

  const pageWarnings = scheduleAndExecute(scheduleArmsBrowserPerfLoadNudge, true);

  assert.equal(pageWarnings.length, 1, "the dispatch failure is observed exactly once");
  assert.match(pageWarnings[0], /dispatch load failed/);
  assert.match(pageWarnings[0], /dispatch failed/);
});

test("T-528: a clean dispatch produces no warning", () => {
  const warnings: string[] = [];
  const { scheduleArmsBrowserPerfLoadNudge } = loadNudgeModule(warnings);

  const pageWarnings = scheduleAndExecute(scheduleArmsBrowserPerfLoadNudge, false);

  assert.equal(pageWarnings.length, 0, "a healthy dispatch stays silent");
  assert.equal(warnings.length, 0, "no main-process warning either");
});

test("T-528: a rejected executeJavaScript is logged instead of silently dropped", async () => {
  const warnings: string[] = [];
  const { scheduleArmsBrowserPerfLoadNudge } = loadNudgeModule(warnings);

  const handlers: Record<string, () => void> = {};
  scheduleArmsBrowserPerfLoadNudge({
    isDestroyed: () => false,
    on: (event: string, handler: () => void) => {
      handlers[event] = handler;
    },
    executeJavaScript: () => Promise.reject(new Error("inject failed")),
  });

  handlers["did-finish-load"]();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(warnings.length, 1, "the rejection is observable exactly once");
  assert.match(warnings[0], /arms-nudge/);
  assert.match(warnings[0], /inject failed/);
});

test("T-528: a destroyed webContents never nudges and never logs", async () => {
  const warnings: string[] = [];
  const { scheduleArmsBrowserPerfLoadNudge } = loadNudgeModule(warnings);

  let executed = 0;
  const handlers: Record<string, () => void> = {};
  scheduleArmsBrowserPerfLoadNudge({
    isDestroyed: () => true,
    on: (event: string, handler: () => void) => {
      handlers[event] = handler;
    },
    executeJavaScript: () => {
      executed += 1;
      return Promise.resolve();
    },
  });

  handlers["did-finish-load"]();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(executed, 0, "no script is injected into a destroyed webContents");
  assert.equal(warnings.length, 0, "a destroyed webContents is not a failure worth logging");
});
