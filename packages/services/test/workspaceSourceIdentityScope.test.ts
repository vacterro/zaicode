import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  collectWorkspaceSourceIdentity,
  WORKSPACE_SOURCE_SCOPE_VERSION,
} from "@zcode/shared/node";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    windowsHide: true,
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepo(t: TestContext, name = "repo"): string {
  const parent = mkdtempSync(join(tmpdir(), "zcode-source-scope-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "source-scope@example.com"]);
  git(dir, ["config", "user.name", "Source Scope"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  return dir;
}

function write(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  return path;
}

function commitAll(dir: string, message: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
}

test("tracked source under generic directory names is product source", async (t) => {
  const dir = createRepo(t);
  const files = {
    "src/main.ts": "main",
    "build/compile.ts": "build",
    "vendor/lib.js": "vendor",
    "audit/report.md": "audit",
    "work/task.ts": "work",
    "release/notes.md": "release",
    "target/output.rs": "target",
    "README.md": "readme",
  };
  for (const [name, body] of Object.entries(files)) write(dir, name, body);
  commitAll(dir, "initial");

  let previous = await collectWorkspaceSourceIdentity(dir);
  assert.ok(previous.authoritative, previous.limitations.join(","));
  assert.ok(previous.files >= Object.keys(files).length, `files=${previous.files}`);

  for (const name of ["build/compile.ts", "vendor/lib.js", "audit/report.md", "work/task.ts", "release/notes.md", "target/output.rs"]) {
    write(dir, name, `${files[name as keyof typeof files]} changed`);
    const next = await collectWorkspaceSourceIdentity(dir);
    assert.notEqual(next.identity, previous.identity, `${name} must participate in source identity`);
    previous = next;
  }
});

test("generated SAIPEN evidence is excluded while acceptance definitions stay visible", async (t) => {
  const dir = createRepo(t);
  write(dir, "src/main.ts", "main");
  write(dir, ".saipen/evidence/run.log", "evidence");
  write(dir, ".saipen/intake/active/SRC-1.md", "requirement v1");
  write(dir, ".saipen/STATE.md", "phase: BUILD");
  commitAll(dir, "initial");

  const first = await collectWorkspaceSourceIdentity(dir);
  assert.ok(first.authoritative, first.limitations.join(","));

  write(dir, ".saipen/evidence/run.log", "evidence grew");
  write(dir, ".saipen/evidence/untracked.log", "new evidence");
  const afterEvidence = await collectWorkspaceSourceIdentity(dir);
  assert.equal(afterEvidence.identity, first.identity, "generated evidence must not change product identity");

  write(dir, ".saipen/intake/active/SRC-1.md", "requirement v2");
  const afterAcceptance = await collectWorkspaceSourceIdentity(dir);
  assert.notEqual(afterAcceptance.identity, first.identity, "changed acceptance requirements must be visible");

  write(dir, ".saipen/STATE.md", "phase: VERIFY");
  const afterState = await collectWorkspaceSourceIdentity(dir);
  assert.equal(afterState.identity, afterAcceptance.identity, "operational state stays outside product identity");
});

test("a nested repository below build/ contributes its own source", async (t) => {
  const root = createRepo(t, "outer");
  write(root, ".gitignore", "build/nested/\n");
  write(root, "README.md", "outer");
  commitAll(root, "outer initial");

  const nested = join(root, "build", "nested");
  mkdirSync(nested, { recursive: true });
  git(nested, ["init", "-q"]);
  git(nested, ["config", "user.email", "source-scope@example.com"]);
  git(nested, ["config", "user.name", "Source Scope"]);
  write(nested, "code.ts", "nested v1");
  commitAll(nested, "nested initial");

  const first = await collectWorkspaceSourceIdentity(root);
  assert.ok(first.authoritative, first.limitations.join(","));
  assert.equal(first.repos, 2, "both the outer and nested repository must contribute");

  write(nested, "code.ts", "nested v2");
  const second = await collectWorkspaceSourceIdentity(root);
  assert.notEqual(second.identity, first.identity);
});

test("project-ignored build artifacts are excluded by the project policy", async (t) => {
  const dir = createRepo(t);
  write(dir, ".gitignore", "node_modules/\ndist/\n");
  write(dir, "src/main.ts", "main");
  commitAll(dir, "initial");

  const first = await collectWorkspaceSourceIdentity(dir);
  write(dir, "node_modules/pkg/index.js", "dependency");
  write(dir, "dist/bundle.js", "artifact");
  const second = await collectWorkspaceSourceIdentity(dir);
  assert.equal(second.identity, first.identity);
});

test("no-Git fallback keeps generic source names and skips toolchain output", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "zcode-source-fallback-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, "project");
  mkdirSync(dir, { recursive: true });
  write(dir, "src/main.ts", "main");
  write(dir, "build/tool.ts", "build");
  write(dir, ".saipen/intake/active/SRC-1.md", "requirement");
  write(dir, ".saipen/evidence/run.log", "evidence");
  write(dir, "node_modules/pkg/index.js", "dependency");
  write(dir, "dist/bundle.js", "artifact");

  const first = await collectWorkspaceSourceIdentity(dir);
  assert.ok(first.authoritative, first.limitations.join(","));
  assert.equal(first.files, 3, `unexpected fallback scope: files=${first.files}`);

  write(dir, "build/tool.ts", "build changed");
  const afterBuild = await collectWorkspaceSourceIdentity(dir);
  assert.notEqual(afterBuild.identity, first.identity);

  write(dir, ".saipen/intake/active/SRC-1.md", "requirement changed");
  const afterAcceptance = await collectWorkspaceSourceIdentity(dir);
  assert.notEqual(afterAcceptance.identity, afterBuild.identity);

  write(dir, ".saipen/evidence/run.log", "evidence grew");
  const afterEvidence = await collectWorkspaceSourceIdentity(dir);
  assert.equal(afterEvidence.identity, afterAcceptance.identity);
});

test("the identity carries the source-scope version", async (t) => {
  const dir = createRepo(t);
  write(dir, "src/main.ts", "main");
  commitAll(dir, "initial");
  const identity = await collectWorkspaceSourceIdentity(dir);
  assert.match(identity.identity, /^content:[0-9a-f]{64}$/);
  assert.ok(WORKSPACE_SOURCE_SCOPE_VERSION.length > 0);
});
