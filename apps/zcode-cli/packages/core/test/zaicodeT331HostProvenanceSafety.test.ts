import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analysisContainsGitAndDirectoryChange,
  analysisContainsGitCommand,
  isGitRuntimeContextUnsafe,
} from "../src/tool/handlers/bash-git-runtime-safety.js";
import { isRuntimeReadOnlyBashCommand } from "../src/tool/handlers/bash-semantics.js";

const gitCommand = (argv: string[]) => ({
  argv,
  name: "git" as const,
});

function makeGitDir(gitDir: string): void {
  mkdirSync(join(gitDir, "objects"), { recursive: true });
  mkdirSync(join(gitDir, "refs"), { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}

function gitWorktree(): { root: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), "t331-git-"));
  const outside = mkdtempSync(join(tmpdir(), "t331-outside-"));
  // Trusted case: a real .git DIRECTORY inside the worktree. The guard treats a
  // `.git` gitdir-pointer file as a linked worktree and holds it to a stricter
  // contract, so the ordinary trusted shape is exercised with the directory.
  makeGitDir(join(root, ".git"));
  return { root, outside };
}

// WORK 1/2/4 (SRC-241): an unresolved executing host is "unknown ownership".
// The read-only classifier must not grant git commands authority before the
// real working directory has been established; all production callers pass it.
test("T-331: git with an unresolved host context is not granted read-only admission", () => {
  assert.equal(isGitRuntimeContextUnsafe(undefined), true);
  assert.equal(isGitRuntimeContextUnsafe({}), true);
  assert.equal(isRuntimeReadOnlyBashCommand("git status", undefined), false);
  assert.equal(isRuntimeReadOnlyBashCommand("git status", {}), false);
});

test("T-331: a trusted git worktree with a real working directory stays read-only", () => {
  const { root, outside } = gitWorktree();
  try {
    const context = { workingDirectory: root, workspaceRoot: root };
    assert.equal(isGitRuntimeContextUnsafe(context), false);
    assert.equal(isRuntimeReadOnlyBashCommand("git status", context), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// WORK 3/4 (SRC-241): a .git gitdir link pointing into another root must not be
// admitted as a trusted runtime. This is the same junction/link class as the
// recorded incident, tested here against ZAICODE's own guard with a disposable
// target (never a real checkout).
test("T-331: a .git link escaping the worktree is classified unsafe", () => {
  const { root, outside } = gitWorktree();
  const linked = join(root, "linked");
  try {
    mkdirSync(linked);
    makeGitDir(join(outside, "gitdir"));
    symlinkSync(join(outside, "gitdir"), join(linked, ".git"), "junction");
    const context = { workingDirectory: linked, workspaceRoot: root };
    assert.equal(isGitRuntimeContextUnsafe(context), true);
    assert.equal(isRuntimeReadOnlyBashCommand("git status", context), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("T-331: git detection still separates git and git+cd forms", () => {
  assert.equal(analysisContainsGitCommand([gitCommand(["git", "status"])]), true);
  assert.equal(analysisContainsGitAndDirectoryChange([gitCommand(["git", "status"])]), false);
  assert.equal(
    analysisContainsGitAndDirectoryChange([
      gitCommand(["git", "status"]),
      { argv: ["cd", "x"], name: "cd" },
    ]),
    true,
  );
});
