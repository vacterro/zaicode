import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  collectWorkspaceSourceIdentity,
  workspaceSourceIdentityDigestCacheStats,
} from "@zcode/shared/node";
import { resolveWorkspaceSourceFingerprint } from "../src/runtime/methods/independent-challenger.js";

/**
 * T-659 / SAIHANDOFF MODE 2 §4: a Git status list is not a content
 * fingerprint. Same HEAD + same ` M app.js` line, different bytes must produce
 * different identities; identical bytes must stay identical; nested
 * repositories and untracked source participate.
 */

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args], {
    cwd,
    stdio: "ignore",
    windowsHide: true,
  });
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-source-identity-"));
  git(root, ["init"]);
  writeFileSync(join(root, "app.js"), "export const a = 1;\n", "utf8");
  git(root, ["add", "app.js"]);
  git(root, ["commit", "-m", "baseline"]);
  return root;
}

test("aborting an in-flight identity read leaves the next read authoritative", async () => {
  const root = repo();
  try {
    const baseline = await collectWorkspaceSourceIdentity(root);
    const controller = new AbortController();
    const cancelled = new Error("identity observation expired");
    const reading = collectWorkspaceSourceIdentity(root, { signal: controller.signal });
    controller.abort(cancelled);
    await assert.rejects(reading, (error) => error === cancelled);

    const next = await collectWorkspaceSourceIdentity(root);
    assert.equal(next.authoritative, true);
    assert.equal(next.identity, baseline.identity);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("same dirty file list with different bytes produces different identities", async () => {
  const root = repo();
  try {
    writeFileSync(join(root, "app.js"), "export const a = 2;\n", "utf8");
    const first = await collectWorkspaceSourceIdentity(root);
    writeFileSync(join(root, "app.js"), "export const a = 999;\n", "utf8");
    const second = await collectWorkspaceSourceIdentity(root);
    assert.equal(first.authoritative, true);
    assert.equal(second.authoritative, true);
    assert.match(first.identity, /^content:[a-f0-9]{64}$/);
    assert.notEqual(first.identity, second.identity, "the status line is identical; the bytes are not");

    writeFileSync(join(root, "app.js"), "export const a = 999;\n", "utf8");
    const same = await collectWorkspaceSourceIdentity(root);
    assert.equal(same.identity, second.identity, "identical bytes keep the identity");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("untracked source changes the identity; ignored artifacts do not", async () => {
  const root = repo();
  try {
    const baseline = await collectWorkspaceSourceIdentity(root);
    writeFileSync(join(root, "untracked.js"), "export const b = 1;\n", "utf8");
    const withUntracked = await collectWorkspaceSourceIdentity(root);
    assert.notEqual(withUntracked.identity, baseline.identity);
    writeFileSync(join(root, "untracked.js"), "export const b = 2;\n", "utf8");
    const changed = await collectWorkspaceSourceIdentity(root);
    assert.notEqual(changed.identity, withUntracked.identity);

    writeFileSync(join(root, ".gitignore"), "dist/\n", "utf8");
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist", "bundle.js"), "generated\n", "utf8");
    const withIgnored = await collectWorkspaceSourceIdentity(root);
    writeFileSync(join(root, "dist", "bundle.js"), "regenerated\n", "utf8");
    const regenerated = await collectWorkspaceSourceIdentity(root);
    assert.equal(regenerated.identity, withIgnored.identity, "ignored build output is not source");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a nested repository contributes its own content", async () => {
  const root = repo();
  try {
    const nested = join(root, "product");
    mkdirSync(nested);
    git(nested, ["init"]);
    writeFileSync(join(nested, "main.ts"), "export const value = 1;\n", "utf8");
    git(nested, ["add", "main.ts"]);
    git(nested, ["commit", "-m", "nested baseline"]);

    const first = await collectWorkspaceSourceIdentity(root);
    assert.equal(first.repos, 2, "the outer and nested repository both participate");
    writeFileSync(join(nested, "main.ts"), "export const value = 2;\n", "utf8");
    const second = await collectWorkspaceSourceIdentity(root);
    assert.notEqual(second.identity, first.identity, "the outer status ignores the nested repo");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("large tracked source is streamed and ignored build trees do not exhaust discovery", async () => {
  const root = repo();
  try {
    const artifact = join(root, "large.bin");
    const content = Buffer.alloc(9 * 1024 * 1024, 97);
    writeFileSync(artifact, content);
    writeFileSync(join(root, ".gitignore"), "dist-accept/\n");
    git(root, ["add", "large.bin", ".gitignore"]);
    git(root, ["commit", "-m", "large tracked input"]);
    const deep = join(root, "dist-accept", ...Array.from({ length: 18 }, (_, index) => String(index)));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "generated.txt"), "generated");

    const initial = await collectWorkspaceSourceIdentity(root);
    assert.deepEqual(initial.limitations, []);
    assert.equal(initial.authoritative, true);
    content[content.length - 1] = 98;
    writeFileSync(artifact, content);
    const changed = await collectWorkspaceSourceIdentity(root);
    assert.notEqual(changed.identity, initial.identity);

    const limited = await collectWorkspaceSourceIdentity(root, { maxFileBytes: 8 * 1024 * 1024 });
    assert.equal(limited.authoritative, false);
    assert.deepEqual(limited.limitations, ["oversized-source:large.bin"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the production fingerprint wrapper answers from the same content identity", async () => {
  const root = repo();
  try {
    writeFileSync(join(root, "app.js"), "export const a = 10;\n", "utf8");
    const first = await resolveWorkspaceSourceFingerprint(root);
    writeFileSync(join(root, "app.js"), "export const a = 11;\n", "utf8");
    const second = await resolveWorkspaceSourceFingerprint(root);
    assert.match(first ?? "", /^content:[a-f0-9]{64}$/);
    assert.notEqual(first, second, "same dirty file list, different bytes");
    assert.equal(await resolveWorkspaceSourceFingerprint(join(root, "missing")), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F02/F03: root-level files participate in an arbitrary project layout", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-source-layout-"));
  try {
    git(root, ["init"]);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "main.py"), "VALUE = 1\n", "utf8");
    writeFileSync(join(root, "boot.ps1"), "Write-Host 1\n", "utf8");
    writeFileSync(join(root, "hotkeys.ahk"), "MsgBox 1\n", "utf8");
    writeFileSync(join(root, "CMakeLists.txt"), "project(a)\n", "utf8");
    writeFileSync(join(root, "project.godot"), "[application]\n", "utf8");
    writeFileSync(join(root, "src", "a.js"), "export const a = 1;\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "baseline"]);

    const baseline = await collectWorkspaceSourceIdentity(root);
    assert.equal(baseline.authoritative, true);
    // `src` exists, so a build-layout source-root list would have hidden main.py.
    for (const [name, before, after] of [
      ["main.py", "VALUE = 1\n", "VALUE = 2\n"],
      ["boot.ps1", "Write-Host 1\n", "Write-Host 2\n"],
      ["hotkeys.ahk", "MsgBox 1\n", "MsgBox 2\n"],
      ["CMakeLists.txt", "project(a)\n", "project(b)\n"],
      ["project.godot", "[application]\n", "[application]\nname=\"b\"\n"],
    ] as const) {
      writeFileSync(join(root, name), after, "utf8");
      const changed = await collectWorkspaceSourceIdentity(root);
      assert.notEqual(changed.identity, baseline.identity, `${name} must participate`);
      writeFileSync(join(root, name), before, "utf8");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F04: truncated discovery cannot claim authoritative coverage", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-source-capped-"));
  try {
    git(root, ["init"]);
    for (const name of ["a.ts", "b.ts", "c.ts"]) {
      writeFileSync(join(root, name), `export const ${name[0]} = 1;\n`, "utf8");
    }
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "baseline"]);
    const capped = await collectWorkspaceSourceIdentity(root, { maxFiles: 1 });
    assert.equal(capped.authoritative, false);
    assert.equal(capped.truncated, true);
    assert.ok(
      capped.limitations.some((limitation) => limitation.startsWith("file-cap-reached")),
      `expected a file-cap limitation, saw ${capped.limitations.join(",")}`,
    );
    const full = await collectWorkspaceSourceIdentity(root);
    assert.equal(full.authoritative, true);
    assert.notEqual(full.identity, capped.identity);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repository nested inside a repository still contributes", async () => {
  const root = repo();
  try {
    const outer = join(root, "vendor-product");
    mkdirSync(outer);
    git(outer, ["init"]);
    writeFileSync(join(outer, "main.go"), "package main\n", "utf8");
    git(outer, ["add", "main.go"]);
    git(outer, ["commit", "-m", "outer nested"]);

    const inner = join(outer, "inner");
    mkdirSync(inner);
    git(inner, ["init"]);
    writeFileSync(join(inner, "main.rs"), "fn main() {}\n", "utf8");
    git(inner, ["add", "main.rs"]);
    git(inner, ["commit", "-m", "deep nested"]);

    const first = await collectWorkspaceSourceIdentity(root);
    assert.equal(first.repos, 3, "the outer, nested and deeply nested repositories participate");
    writeFileSync(join(inner, "main.rs"), "fn main() { let _ = 1; }\n", "utf8");
    const second = await collectWorkspaceSourceIdentity(root);
    assert.notEqual(second.identity, first.identity);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tracked agent evidence is not source; tracked source still participates", async () => {
  const root = repo();
  try {
    // The ZAICODE workspace tracks its own SAIPEN memory: 17,311 tracked entries
    // and 3.1 GB, re-read on every identity observation unless the Git path and
    // the bounded walk share one exclusion policy.
    mkdirSync(join(root, ".saipen", "evidence"), { recursive: true });
    writeFileSync(join(root, ".saipen", "evidence", "report.md"), "evidence v1\n".repeat(100), "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "agent memory"]);

    const baseline = await collectWorkspaceSourceIdentity(root);
    assert.equal(baseline.files, 1, "only the product source file is hashed");

    writeFileSync(join(root, ".saipen", "evidence", "report.md"), "evidence v2\n".repeat(100), "utf8");
    const afterEvidence = await collectWorkspaceSourceIdentity(root);
    assert.equal(afterEvidence.identity, baseline.identity, "agent evidence is not product source");

    writeFileSync(join(root, "app.js"), "export const a = 42;\n", "utf8");
    const afterSource = await collectWorkspaceSourceIdentity(root);
    assert.notEqual(afterSource.identity, baseline.identity, "real source changes still move the identity");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unchanged workspace reuses cached digests instead of re-reading every byte", async () => {
  const root = repo();
  try {
    // Park the file outside the filesystem's timestamp granularity so its stat
    // identity is stable before the second read (the racy-clean guard).
    writeFileSync(join(root, "app.js"), "export const a = 1;\n// settled\n", "utf8");
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_100));
    const before = workspaceSourceIdentityDigestCacheStats();
    const first = await collectWorkspaceSourceIdentity(root);
    const afterFirst = workspaceSourceIdentityDigestCacheStats();
    const second = await collectWorkspaceSourceIdentity(root);
    const afterSecond = workspaceSourceIdentityDigestCacheStats();

    assert.equal(second.identity, first.identity);
    assert.ok(
      afterFirst.misses > before.misses,
      "the first scan actually hashed the file",
    );
    assert.equal(
      afterSecond.misses,
      afterFirst.misses,
      "the second scan of unchanged bytes must not hash anything again",
    );
    assert.ok(afterSecond.hits > afterFirst.hits, "the second scan reused a cached digest");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a same-size rewrite inside the timestamp window is still detected", async () => {
  const root = repo();
  try {
    writeFileSync(join(root, "app.js"), "export const a = 1;\n", "utf8");
    const first = await collectWorkspaceSourceIdentity(root);
    writeFileSync(join(root, "app.js"), "export const a = 2;\n", "utf8");
    const second = await collectWorkspaceSourceIdentity(root);
    assert.equal(first.authoritative, true);
    assert.notEqual(
      second.identity,
      first.identity,
      "a same-size rewrite must never be served the previous digest",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a non-Git workspace falls back to a bounded content walk", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-source-walk-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.py"), "VALUE = 1\n", "utf8");
    const first = await collectWorkspaceSourceIdentity(root);
    assert.match(first.identity, /^no-git:[a-f0-9]{64}$/);
    assert.equal(first.revision, null);
    writeFileSync(join(root, "src", "app.py"), "VALUE = 2\n", "utf8");
    const second = await collectWorkspaceSourceIdentity(root);
    assert.notEqual(second.identity, first.identity);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T32: a non-Git workspace obeys its own .gitignore files, root and nested", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-source-ignore-"));
  const write = (name: string, text: string) => {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text, "utf8");
  };
  const identity = async () => (await collectWorkspaceSourceIdentity(root)).identity;
  try {
    write(".gitignore", "/logs/\n*.tmp\n");
    write("src/app.py", "VALUE = 1\n");
    write("src/logs/kept.py", "VALUE = 1\n");
    write("tool/.gitignore", "state.json\n!keep.tmp\n");
    write("tool/keep.tmp", "source\n");
    const first = await collectWorkspaceSourceIdentity(root);
    assert.equal(first.authoritative, true);
    const same = async (message: string) => assert.equal(await identity(), first.identity, message);
    const differs = async (message: string) => assert.notEqual(await identity(), first.identity, message);

    write("logs/run/receipt.json", "{}\n");
    await same("the project's own ignored logs are not source");
    write("src/cache.tmp", "x\n");
    await same("an ignored file name is not source at any depth");
    write("tool/state.json", "{}\n");
    await same("a nested .gitignore governs its own directory");

    write("src/state.json", "{}\n");
    await differs("a nested rule does not leak to a sibling");
    rmSync(join(root, "src/state.json"));
    await same("back to the first tree");
    write("src/logs/kept.py", "VALUE = 2\n");
    await differs("an anchored rule does not hide a deeper directory of the same name");
    write("src/logs/kept.py", "VALUE = 1\n");
    write("tool/keep.tmp", "changed\n");
    await differs("a nested negation brings the file back");
    write("tool/keep.tmp", "source\n");
    await same("back to the first tree");
    rmSync(join(root, "src/cache.tmp"));
    rmSync(join(root, "logs"), { recursive: true });
    rmSync(join(root, "tool/state.json"));
    const clean = await identity();
    write(".gitignore", "/logs/\n");
    assert.notEqual(await identity(), clean, "the ignore policy is itself source, with the same files in scope");
    write(".gitignore", ".*\n");
    const selfIgnoring = await identity();
    write(".gitignore", ".*\n# the same rule, another policy file\n");
    assert.notEqual(await identity(), selfIgnoring, "a .gitignore that matches itself is still hashed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T823: a workspace that cannot be authoritative is refused before any byte is hashed", async () => {
  const plain = mkdtempSync(join(tmpdir(), "zcode-source-cap-"));
  const tracked = repo();
  try {
    for (const root of [plain, tracked]) {
      for (let i = 0; i < 12; i++) writeFileSync(join(root, `f${i}.ts`), `export const v = ${i};\n`, "utf8");
      const scan = async (maxFiles: number, authoritativeOnly: boolean) => {
        const work = { filesEnumerated: 0, statOperations: 0, bytesHashed: 0, bytesReused: 0 };
        const identity = await collectWorkspaceSourceIdentity(root, { maxFiles, authoritativeOnly, fresh: true, work });
        return { identity, bytes: work.bytesHashed };
      };
      const partial = await scan(5, false);
      assert.ok(partial.bytes > 0);
      assert.equal(partial.identity.authoritative, false);
      const refused = await scan(5, true);
      assert.equal(refused.bytes, 0);
      assert.equal(refused.identity.identity, "");
      assert.equal(refused.identity.authoritative, false);
      assert.match(refused.identity.limitations.join(), /file-cap-reached/);
      // Within the limits the early exit changes nothing about the answer.
      const [full, gated] = [await scan(100, false), await scan(100, true)];
      assert.equal(full.identity.authoritative, true);
      assert.equal(gated.identity.identity, full.identity.identity);
    }
  } finally {
    rmSync(plain, { recursive: true, force: true });
    rmSync(tracked, { recursive: true, force: true });
  }
});

test("T32: an ignored entry past the file cap does not make the scan incomplete", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-source-ignore-cap-"));
  try {
    writeFileSync(join(root, ".gitignore"), "z-*.log\n", "utf8");
    writeFileSync(join(root, "a.py"), "VALUE = 1\n", "utf8");
    writeFileSync(join(root, "z-run.log"), "noise\n", "utf8");
    const scan = await collectWorkspaceSourceIdentity(root, { maxFiles: 2 });
    assert.equal(scan.files, 2, "the policy and the one source file");
    assert.equal(scan.authoritative, true, "every file in scope was hashed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The Director reads the identity of projects whose own agents commit meanwhile. A
 * plain `git status` refreshes a stale index and takes `.git/index.lock` for it, so
 * the agent's `git add` or `git commit` at that moment fails. The read writes nothing.
 */
test("reading the identity of a repository never rewrites its index", async () => {
  const root = repo();
  try {
    const later = new Date(Date.now() + 120_000);
    utimesSync(join(root, "app.js"), later, later);
    const index = readFileSync(join(root, ".git", "index"));
    const scan = await collectWorkspaceSourceIdentity(root, { withDirty: true });
    assert.equal(scan.authoritative, true);
    assert.ok(readFileSync(join(root, ".git", "index")).equals(index), "the index is exactly as it was");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
