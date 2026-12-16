import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  deliverSaipen0Handoff,
  saipen0HandoffSlug,
  saipen0HandoffStem,
  saipen0HandoffTitle,
} from "../src/zaicode/zaicodeSaipen0Inbox.js";

/**
 * The SAIPEN 0.0.1 handoff inbox writer (`audit/ingest/`).
 *
 * The dangerous directions are replacing a file the receiver still needs and
 * handing over half a file. The delivered bytes are verbatim, the temp name
 * never survives, and an existing waiting/taken/archived name is skipped.
 */

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-saipen0-inbox-"));
  mkdirSync(join(dir, "audit", "ingest"), { recursive: true });
  mkdirSync(join(dir, "audit", "archive"), { recursive: true });
  return dir;
}

const AT = new Date("2026-12-15T22:31:26Z");

test("1. delivery writes the audit verbatim into audit/ingest under a new name", () => {
  const dir = project();
  try {
    const text = "<!-- saipen-audit-envelope\n-->\n# Audit\n\nbody\n";
    const result = deliverSaipen0Handoff({
      projectPath: dir,
      text,
      title: "Audit CORE",
      at: AT,
      pid: 1234,
    });
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.name : "", "20261215-223126-audit-core");
    assert.equal(result.ok ? result.rel : "", "audit/ingest/20261215-223126-audit-core.md");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-audit-core.md"), "utf8"), text);
    const leftovers = readdirSync(join(dir, "audit", "ingest")).filter((n) => n.startsWith(".saipen-"));
    assert.deepEqual(leftovers, [], "the temporary dot-name is removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. a second delivery at the same instant gets -2 and never replaces the first", () => {
  const dir = project();
  try {
    const first = deliverSaipen0Handoff({ projectPath: dir, text: "first body\n", title: "audit", at: AT });
    const second = deliverSaipen0Handoff({ projectPath: dir, text: "second body\n", title: "audit", at: AT });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.ok ? second.name : "", "20261215-223126-audit-2");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-audit.md"), "utf8"), "first body\n");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-audit-2.md"), "utf8"), "second body\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. archived and taken names are never reused", () => {
  const dir = project();
  try {
    writeFileSync(join(dir, "audit", "archive", "20261215-223126-audit.md"), "archived");
    writeFileSync(join(dir, "audit", "ingest", "20261215-223126-audit-2.taken.md"), "taken");
    const result = deliverSaipen0Handoff({ projectPath: dir, text: "new\n", title: "audit", at: AT });
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.name : "", "20261215-223126-audit-3");
    assert.equal(readFileSync(join(dir, "audit", "archive", "20261215-223126-audit.md"), "utf8"), "archived");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. an empty handoff and a missing project are refused, not written", () => {
  const dir = project();
  try {
    const empty = deliverSaipen0Handoff({ projectPath: dir, text: "  \n", title: "x", at: AT });
    assert.equal(empty.ok, false);
    assert.equal(empty.ok ? "" : empty.code, "EMPTY_HANDOFF");
    assert.equal(existsSync(join(dir, "audit", "ingest", "20261215-223126-x.md")), false);

    const missing = deliverSaipen0Handoff({ projectPath: join(dir, "nope"), text: "x", title: "x", at: AT });
    assert.equal(missing.ok, false);
    assert.equal(missing.ok ? "" : missing.code, "NOT_A_PROJECT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. title is the first non-empty line without heading marks; slug is lowercase ASCII up to 48", () => {
  assert.equal(saipen0HandoffTitle("\n## Audit CORE!!\nrest"), "Audit CORE!!");
  assert.equal(saipen0HandoffSlug("Audit CORE!!"), "audit-core");
  assert.equal(saipen0HandoffSlug("---"), "handoff");
  assert.equal(saipen0HandoffSlug("привет мир"), "handoff");
  assert.equal(saipen0HandoffSlug("a".repeat(80)).length, 48);
  assert.equal(
    saipen0HandoffStem("# SAIHANDOFF — ZAICODE audit", undefined, AT),
    "20261215-223126-saihandoff-zaicode-audit",
  );
});

test("6. the default title comes from the text itself", () => {
  const dir = project();
  try {
    const result = deliverSaipen0Handoff({ projectPath: dir, text: "\n# My Audit\nbody", at: AT });
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.name : "", "20261215-223126-my-audit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- SAIHANDOFF ZAICODE COMPLETE REBIRTH, P1 "SAIHANDOFF producer" ---------

import { spawn as spawnChild } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  deliverSaipen0HandoffPreferringSaipen,
  findWaitingSaipen0Handoff,
} from "../src/zaicode/zaicodeSaipen0Inbox.js";
import { resolveSaipen0Executable } from "../src/zaicode/zaicodeSaipenV1.js";

const AWKWARD = "\uFEFF# Ülevaade — 監査 🚀\r\nline two\r\n\ttrailing  \n\u0000nul\n";

function ingestFiles(dir: string): string[] {
  return readdirSync(join(dir, "audit", "ingest")).sort();
}

test("7. the delivered bytes are the input's exactly (BOM, CRLF, non-ASCII, NUL)", () => {
  const dir = project();
  try {
    const result = deliverSaipen0Handoff({ projectPath: dir, text: AWKWARD, title: "bytes", at: AT });
    assert.equal(result.ok, true);
    assert.ok(readFileSync(result.ok ? result.path : "").equals(Buffer.from(AWKWARD, "utf8")));
    assert.deepEqual(ingestFiles(dir), ["20261215-223126-bytes.md"], "no temporary file survives");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("8. without hard links the exclusive copy never replaces a name another writer took", () => {
  const dir = project();
  try {
    const noLinks = () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    };
    // A competitor creates the first name between our check and our write.
    const racing = (from: string, to: string) => {
      writeFileSync(join(dir, "audit", "ingest", "20261215-223126-race.md"), "competitor");
      noLinks();
      void from;
      void to;
    };
    const result = deliverSaipen0Handoff({ projectPath: dir, text: "mine\n", title: "race", at: AT, link: racing });
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.name : "", "20261215-223126-race-2");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-race.md"), "utf8"), "competitor");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-race-2.md"), "utf8"), "mine\n");
    assert.deepEqual(ingestFiles(dir).filter((f) => f.startsWith(".")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("9. a retry of a delivery that already happened is recognized, not repeated", () => {
  const dir = project();
  try {
    const first = deliverSaipen0Handoff({ projectPath: dir, text: "same\n", title: "retry", at: AT });
    const again = deliverSaipen0Handoff({ projectPath: dir, text: "same\n", title: "retry", at: AT });
    assert.equal(again.ok && again.existing, true);
    assert.equal(again.ok ? again.path : "", first.ok ? first.path : "x");
    assert.deepEqual(ingestFiles(dir), ["20261215-223126-retry.md"]);
    assert.equal(findWaitingSaipen0Handoff(dir, "other\n"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10. concurrent writers (separate processes, same name) each keep their own file, bytes intact", async () => {
  const dir = project();
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "zaicode", "zaicodeSaipen0Inbox.ts")).href;
  try {
    const writers = 8;
    const runs = Array.from({ length: writers }, (_, i) =>
      new Promise<string>((resolveRun, reject) => {
        const code =
          `const m = await import(${JSON.stringify(moduleUrl)});` +
          `const r = m.deliverSaipen0Handoff({ projectPath: ${JSON.stringify(dir)}, text: "writer ${i}\\n", title: "burst", at: new Date(${AT.getTime()}) });` +
          `process.stdout.write(JSON.stringify(r));`;
        const child = spawnChild(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => (out += String(c)));
        child.stderr.on("data", (c) => (err += String(c)));
        child.once("close", (status) => (status === 0 ? resolveRun(out) : reject(new Error(err))));
      }),
    );
    const results = (await Promise.all(runs)).map((out) => JSON.parse(out));
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    const names = new Set(results.map((r) => r.name));
    assert.equal(names.size, writers, "every writer got its own name");
    const files = ingestFiles(dir);
    assert.equal(files.length, writers, files.join(","));
    const bodies = files.map((f) => readFileSync(join(dir, "audit", "ingest", f), "utf8")).sort();
    assert.deepEqual(bodies, Array.from({ length: writers }, (_, i) => `writer ${i}\n`).sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("11. SAIPEN's own `handoff send` is preferred; a failing binary is a failure, never a silent fallback", async () => {
  const dir = project();
  try {
    const calls: string[][] = [];
    const delivered = await deliverSaipen0HandoffPreferringSaipen(
      { projectPath: dir, text: "via saipen\n", title: "pref" },
      {
        exe: "C:/x/saipen.exe",
        run: async (_exe, args, _cwd, stdin) => {
          calls.push(args);
          const path = join(dir, "audit", "ingest", "20261216-000000-pref.md");
          writeFileSync(path, stdin);
          return `delivered: ${path}\n`;
        },
      },
    );
    assert.equal(delivered.ok && delivered.via, "saipen");
    assert.deepEqual(calls[0]!.slice(0, 2), ["handoff", "send"]);
    assert.deepEqual(calls[0]!.slice(3), ["-", "--title", "pref"]);

    const failed = await deliverSaipen0HandoffPreferringSaipen(
      { projectPath: dir, text: "lock timeout\n", title: "busy" },
      { exe: "C:/x/saipen.exe", run: async () => { throw new Error("exited 1: audit/ingest/.lock is held"); } },
    );
    assert.equal(failed.ok, false);
    assert.deepEqual(ingestFiles(dir), ["20261216-000000-pref.md"], "no fallback write behind a failing SAIPEN");

    const lying = await deliverSaipen0HandoffPreferringSaipen(
      { projectPath: dir, text: "the real text\n", title: "lie" },
      { exe: "C:/x/saipen.exe", run: async () => `delivered: ${join(dir, "audit", "ingest", "20261216-000000-pref.md")}\n` },
    );
    assert.equal(lying.ok, false, "a claimed path holding other bytes is not a delivery");

    const none = await deliverSaipen0HandoffPreferringSaipen({ projectPath: dir, text: "no binary\n", title: "nobin", at: AT }, { exe: null });
    assert.equal(none.ok && none.via, "fallback");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The release acceptance names the shipped binary in SAIPEN0_TEST_EXE and sets
// SAIPEN0_TEST_REQUIRED=1: then a missing binary fails instead of skipping.
const REAL_EXE = process.env.SAIPEN0_TEST_EXE || resolveSaipen0Executable();
test("12. with the installed 0.0.1 binary: verbatim bytes, and concurrent sends never collide", { skip: REAL_EXE || process.env.SAIPEN0_TEST_REQUIRED === "1" ? false : "saipen 0.0.1 binary not installed" }, async () => {
  const dir = project();
  const exe = { exe: REAL_EXE ?? "saipen-binary-missing" };
  try {
    const one = await deliverSaipen0HandoffPreferringSaipen({ projectPath: dir, text: AWKWARD.replace("\u0000", ""), title: "real" }, exe);
    assert.equal(one.ok && one.via, "saipen", JSON.stringify(one));
    const burst = await Promise.all(
      Array.from({ length: 6 }, (_, i) => deliverSaipen0HandoffPreferringSaipen({ projectPath: dir, text: `burst ${i}\n`, title: "burst" }, exe)),
    );
    assert.ok(burst.every((r) => r.ok && r.via === "saipen"), JSON.stringify(burst));
    const names = new Set(burst.map((r) => (r.ok ? r.name : "")));
    assert.equal(names.size, 6);
    const files = ingestFiles(dir).filter((f) => f.endsWith(".md"));
    assert.equal(files.length, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
