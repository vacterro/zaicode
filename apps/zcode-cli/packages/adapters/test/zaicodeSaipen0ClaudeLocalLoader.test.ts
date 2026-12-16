// Run from apps/zcode-cli/packages/adapters:
//   node --import tsx --test test/zaicodeSaipen0ClaudeLocalLoader.test.ts
// SAIHANDOFF XXVIII addendum 4/4b: the runtime loader reads the hooks that
// `saipen init --claude` writes to .claude/settings.local.json exactly as the
// trust review does (one shared reading), never rejects the file for Claude's
// own keys, and the hooks it yields are switched on and rooted at the project.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildWorkspaceHookBundleSnapshot,
  readWorkspaceHookProjectSources,
  resolveWorkspaceHookRuntimeRoot,
} from "@zcode/shared/workspace-hook-discovery";
import { loadProjectConfigs } from "../src/config/project-config.adapter.js";

// The exact shape `saipen init --claude` writes (SAIPEN rebirth 0.0.1).
const CMD = '"C:/tools/saipen0/saipen.exe" hook claude';
const SAIPEN_HOOKS = {
  SessionStart: [{ hooks: [{ type: "command", command: CMD }] }],
  Stop: [{ hooks: [{ type: "command", command: CMD }] }],
  UserPromptSubmit: [{ hooks: [{ type: "command", command: CMD }] }],
};

function project(files: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-claude-local-"));
  mkdirSync(join(dir, ".git"));
  for (const [rel, value] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

const events = (d: ReturnType<typeof loadProjectConfigs>) =>
  d.hookCandidates.flatMap((c) => Object.keys(c.hooks.events ?? {})).sort();
const invalid = (d: ReturnType<typeof loadProjectConfigs>) =>
  d.diagnostics.filter((x) => x.code === "config_file_invalid");

/** Each event's hooks as the snapshot would run them (configuredEnabled), counted. */
function runnable(d: ReturnType<typeof loadProjectConfigs>, workspacePath: string) {
  const snapshot = buildWorkspaceHookBundleSnapshot({
    workspaceIdentity: workspacePath,
    workspacePath,
    sources: d.hookCandidates,
    // The production default user config declares no hooks root (hooks.enabled false).
    runtimeRoot: resolveWorkspaceHookRuntimeRoot([{ enabled: false }, ...d.hookCandidates.map((c) => c.hooks)]),
  });
  const count: Record<string, number> = {};
  for (const hook of snapshot?.hooks ?? []) {
    if (hook.configuredEnabled) count[hook.event] = (count[hook.event] ?? 0) + 1;
  }
  return count;
}

test("the file `saipen init --claude` writes gives the three SAIPEN hooks, as trust review sees them", async () => {
  const p = project({ ".claude/settings.local.json": { hooks: SAIPEN_HOOKS } });
  try {
    const d = loadProjectConfigs(p.dir);
    assert.deepEqual(invalid(d), []);
    assert.deepEqual(events(d), ["SessionStart", "Stop", "UserPromptSubmit"]);
    const r = await readWorkspaceHookProjectSources({ workingDirectory: p.dir });
    assert.equal(r.errors.length, 0);
    assert.equal(r.sources.length, 1);
    assert.deepEqual(d.hookCandidates[0], r.sources[0], "runtime and trust review build the same source");
  } finally {
    p.dispose();
  }
});

test("each SAIPEN hook is configured to run exactly once, with no user-level hooks root", () => {
  const p = project({ ".claude/settings.local.json": { hooks: SAIPEN_HOOKS } });
  try {
    assert.deepEqual(runnable(loadProjectConfigs(p.dir), p.dir), { SessionStart: 1, Stop: 1, UserPromptSubmit: 1 });
  } finally {
    p.dispose();
  }
});

test("Claude's disableAllHooks switches the file's hooks off", () => {
  const p = project({ ".claude/settings.local.json": { disableAllHooks: true, hooks: SAIPEN_HOOKS } });
  try {
    assert.deepEqual(runnable(loadProjectConfigs(p.dir), p.dir), {});
  } finally {
    p.dispose();
  }
});

test("the hook source is rooted at the project, not at .claude/", async () => {
  const p = project({ ".claude/settings.local.json": { hooks: SAIPEN_HOOKS } });
  try {
    const d = loadProjectConfigs(p.dir);
    const r = await readWorkspaceHookProjectSources({ workingDirectory: p.dir });
    assert.equal(d.hookCandidates[0]!.baseDir, r.sources[0]!.baseDir);
    assert.equal(d.hookCandidates[0]!.baseDir.toLowerCase(), p.dir.toLowerCase());
    assert.equal(d.files[0]!.baseDir.toLowerCase(), p.dir.toLowerCase());
  } finally {
    p.dispose();
  }
});

test("Claude's own keys never make the file invalid, and never enter the runtime config", () => {
  const p = project({
    ".claude/settings.local.json": {
      permissions: { allow: ["Bash(git status)"] },
      env: { FOO: "1" },
      enabledPlugins: { x: true },
      plugins: { enabledPlugins: { "legacy@x": true } },
      hooks: SAIPEN_HOOKS,
    },
  });
  try {
    const before = readFileSync(join(p.dir, ".claude/settings.local.json"), "utf8");
    const d = loadProjectConfigs(p.dir);
    assert.deepEqual(invalid(d), []);
    assert.deepEqual(events(d), ["SessionStart", "Stop", "UserPromptSubmit"]);
    for (const f of d.files) assert.deepEqual(Object.keys(f.config), []);
    assert.equal(readFileSync(join(p.dir, ".claude/settings.local.json"), "utf8"), before, "Claude's file is never rewritten");
  } finally {
    p.dispose();
  }
});

test("a Claude event or hook type this host does not run is reported, and costs no SAIPEN hook", async () => {
  const p = project({
    ".claude/settings.local.json": {
      hooks: {
        ...SAIPEN_HOOKS,
        Notification: [{ hooks: [{ type: "command", command: "notify" }] }],
        Stop: [{ hooks: [{ type: "command", command: CMD }, { type: "prompt", prompt: "judge" }] }],
      },
    },
  });
  try {
    const d = loadProjectConfigs(p.dir);
    assert.deepEqual(invalid(d), []);
    assert.deepEqual(
      d.diagnostics.filter((x) => x.code === "config_claude_hook_ignored").map((x) => x.path).sort(),
      ["hooks.Notification", "hooks.Stop[0].hooks[1]"],
    );
    assert.deepEqual(runnable(d, p.dir), { SessionStart: 1, Stop: 1, UserPromptSubmit: 1 });
    const r = await readWorkspaceHookProjectSources({ workingDirectory: p.dir });
    assert.deepEqual(d.hookCandidates[0], r.sources[0]);
  } finally {
    p.dispose();
  }
});

test("a Claude file with no hooks is no hook source and no error", () => {
  const p = project({ ".claude/settings.local.json": { permissions: { allow: [] } } });
  try {
    const d = loadProjectConfigs(p.dir);
    assert.deepEqual(invalid(d), []);
    assert.equal(d.hookCandidates.length, 0);
  } finally {
    p.dispose();
  }
});

test("a broken Claude file is an explicit error, not a silent drop", () => {
  const p = project({ ".claude/settings.local.json": "{ not json" });
  try {
    const d = loadProjectConfigs(p.dir);
    assert.equal(invalid(d).length, 1);
    assert.equal(d.hookCandidates.length, 0);
  } finally {
    p.dispose();
  }
});

test(".zcode/config.json keeps its own schema next to a Claude file", () => {
  const p = project({
    ".zcode/config.json": { hooks: { events: { Stop: [{ hooks: [{ type: "process", command: "node", args: ["x.mjs"] }] }] } } },
    ".claude/settings.local.json": { hooks: SAIPEN_HOOKS },
  });
  try {
    const d = loadProjectConfigs(p.dir);
    assert.deepEqual(invalid(d), []);
    assert.equal(d.hookCandidates.length, 2);
    assert.deepEqual(events(d), ["SessionStart", "Stop", "Stop", "UserPromptSubmit"]);
  } finally {
    p.dispose();
  }
});

test("a .zcode/config.json in Claude's shape is still refused (only the Claude file gets the Claude reading)", () => {
  const p = project({ ".zcode/config.json": { hooks: SAIPEN_HOOKS } });
  try {
    const d = loadProjectConfigs(p.dir);
    assert.equal(invalid(d).length, 1);
    assert.equal(d.hookCandidates.length, 0);
  } finally {
    p.dispose();
  }
});

// The production layout itself: the file the installed `saipen init --claude` writes.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";

// The release acceptance names the shipped binary in SAIPEN0_TEST_EXE and sets
// SAIPEN0_TEST_REQUIRED=1: then a missing binary fails instead of skipping.
const INSTALLED = process.env.SAIPEN0_TEST_EXE || join(process.env.SAIPEN0_HOME?.trim() || join(homedir(), ".saipen0"), "bin", process.platform === "win32" ? "saipen.exe" : "saipen");

test("the real `saipen init --claude` output: three hooks, each runnable once, same in runtime and trust review", { skip: existsSync(INSTALLED) || process.env.SAIPEN0_TEST_REQUIRED === "1" ? false : "saipen 0.0.1 binary not installed" }, async () => {
  const p = project({});
  try {
    execFileSync(INSTALLED, ["init", "--claude"], { cwd: p.dir, windowsHide: true, stdio: "pipe" });
    const d = loadProjectConfigs(p.dir);
    assert.deepEqual(invalid(d), []);
    assert.deepEqual(events(d), ["SessionStart", "Stop", "UserPromptSubmit"]);
    assert.deepEqual(runnable(d, p.dir), { SessionStart: 1, Stop: 1, UserPromptSubmit: 1 });
    const r = await readWorkspaceHookProjectSources({ workingDirectory: p.dir });
    assert.deepEqual(d.hookCandidates[0], r.sources[0]);
    for (const hook of Object.values(d.hookCandidates[0]!.hooks.events ?? {}).flat().flatMap((m) => m!.hooks)) {
      assert.match(hook.command, /saipen/i, "the SAIPEN cap exemption recognizes the hook by its command");
    }
  } finally {
    p.dispose();
  }
});
