import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readWorkspaceHookProjectSources } from "../src/workspace-hook-config.js";

/**
 * SAIPEN 0.0.1 writes its per-project hooks with `saipen init --claude` into
 * `.claude/settings.local.json` (Claude Code's own shape: events directly under
 * `hooks`). The project hook discovery must read that file as a project hook
 * source so those hooks become reviewable/trustable in ZAICODE sessions, next
 * to `zcode.json` and `.zcode/config.json`.
 */
const SAIPEN_0_HOOKS = {
  hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: '"C:/Users/u/.saipen0/bin/saipen.exe" hook claude' }] }],
    Stop: [{ hooks: [{ type: "command", command: '"C:/Users/u/.saipen0/bin/saipen.exe" hook claude' }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: '"C:/Users/u/.saipen0/bin/saipen.exe" hook claude' }] }],
  },
};

test("SAIPEN 0.x `.claude/settings.local.json` is a project hook source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-claude-local-hooks-"));
  try {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify(SAIPEN_0_HOOKS));
    const { sources, errors } = await readWorkspaceHookProjectSources({ workingDirectory: dir });
    assert.deepEqual(errors, []);
    assert.equal(sources.length, 1);
    const source = sources[0]!;
    assert.equal(source.configFileKind, ".claude/settings.local.json");
    assert.equal(source.editable, false);
    assert.deepEqual(Object.keys(source.hooks.events ?? {}).sort(), [
      "SessionStart",
      "Stop",
      "UserPromptSubmit",
    ]);
    const first = source.hooks.events?.SessionStart?.[0]?.hooks[0] as { type: string; command: string };
    assert.equal(first.type, "command");
    assert.match(first.command, /saipen\.exe" hook claude/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a zcode.json project source still wins its own file and kind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-hooks-json-"));
  try {
    writeFileSync(
      join(dir, "zcode.json"),
      JSON.stringify({ hooks: { enabled: true, events: { Stop: [{ hooks: [{ type: "command", command: "echo bye" }] }] } } }),
    );
    const { sources, errors } = await readWorkspaceHookProjectSources({ workingDirectory: dir });
    assert.deepEqual(errors, []);
    assert.equal(sources.length, 1);
    assert.equal(sources[0]!.configFileKind, "zcode.json");
    assert.equal(sources[0]!.hooks.enabled, true);
    assert.equal(sources[0]!.hooks.events?.Stop?.[0]?.hooks[0]?.command, "echo bye");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed .claude/settings.local.json is an error, never a silent drop of other sources", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-claude-local-bad-"));
  try {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(
      join(dir, ".claude", "settings.local.json"),
      // A supported event in a shape no reader can run (a command hook without
      // its command): explicit error. An event ZAICODE does not run (Claude's
      // Notification) is left out instead: see the test below.
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command" }] }] } }),
    );
    writeFileSync(
      join(dir, "zcode.json"),
      JSON.stringify({ hooks: { events: { Stop: [{ hooks: [{ type: "command", command: "echo bye" }] }] } } }),
    );
    const { sources, errors } = await readWorkspaceHookProjectSources({ workingDirectory: dir });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]!.configFileKind, "zcode.json");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.path, /settings\.local\.json$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Claude file whose only hooks are events this host does not run is no source and no error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-claude-local-unsupported-"));
  try {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(
      join(dir, ".claude", "settings.local.json"),
      JSON.stringify({ hooks: { Notification: [{ hooks: [{ type: "command", command: "x" }] }] } }),
    );
    const { sources, errors } = await readWorkspaceHookProjectSources({ workingDirectory: dir });
    assert.equal(sources.length, 0);
    assert.equal(errors.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
