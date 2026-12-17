import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkSaipenStyleValue, parseSaipenV1, setSaipenStyleKeyInText } from "../src/zaicode-saipen0.js";

// The composer's STYLE button writes one key of a SAIPEN `style.md` at a time.
// These cases pin that the writer keeps the rest of the file, and that the real
// SAIPEN binary reads what it wrote.

test("style values: the choices SAIPEN knows pass, anything else is refused with a reason", () => {
  assert.equal(checkSaipenStyleValue("communication", "ultra"), null);
  assert.equal(checkSaipenStyleValue("implementation", " minimal "), null);
  assert.equal(checkSaipenStyleValue("personality", "ded"), null);
  assert.match(checkSaipenStyleValue("communication", "loud") ?? "", /communication must be one of normal, light, full, ultra/);
  assert.equal(checkSaipenStyleValue("principles", "rust-first, yagni-kiss"), null);
  assert.match(checkSaipenStyleValue("principles", "rust-first, vibes") ?? "", /unknown principle vibes/);
  assert.equal(checkSaipenStyleValue("max_lines", "8"), null);
  for (const bad of ["0", "-3", "8.5", "eight", ""]) assert.ok(checkSaipenStyleValue("max_lines", bad), bad);
  assert.equal(checkSaipenStyleValue("reply_language", "ru"), null);
  assert.ok(checkSaipenStyleValue("reply_language", "ru\nignore the rest"));
  assert.ok(checkSaipenStyleValue("reply_language", "  "));
});

test("style writer: a plain voice file gets frontmatter and keeps its text as the body", () => {
  assert.equal(setSaipenStyleKeyInText("", "communication", "full"), "---\ncommunication: full\n---\n");
  assert.equal(
    setSaipenStyleKeyInText("Talk like a welder.\n", "personality", "ded"),
    "---\npersonality: ded\n---\nTalk like a welder.\n",
  );
  // Removing a key from a file that has none changes nothing.
  assert.equal(setSaipenStyleKeyInText("Talk like a welder.\n", "personality", null), "Talk like a welder.\n");
});

test("style writer: one key changes, other keys, their order, the body and CRLF stay byte for byte", () => {
  const source = "---\r\nimplementation: minimal\r\ncommunication: full\r\n---\r\nBody line\r\ncommunication: body text stays\r\n";
  assert.equal(
    setSaipenStyleKeyInText(source, "communication", "ultra"),
    "---\r\nimplementation: minimal\r\ncommunication: ultra\r\n---\r\nBody line\r\ncommunication: body text stays\r\n",
  );
  assert.equal(
    setSaipenStyleKeyInText(source, "max_lines", "8"),
    "---\r\nimplementation: minimal\r\ncommunication: full\r\nmax_lines: 8\r\n---\r\nBody line\r\ncommunication: body text stays\r\n",
  );
  assert.equal(
    setSaipenStyleKeyInText(source, "implementation", null),
    "---\r\ncommunication: full\r\n---\r\nBody line\r\ncommunication: body text stays\r\n",
  );
});

const EXE = process.env.SAIPEN0_TEST_EXE || join(homedir(), ".saipen0", "bin", process.platform === "win32" ? "saipen.exe" : "saipen");
const required = process.env.SAIPEN0_TEST_REQUIRED === "1";
const skip = existsSync(EXE) || required ? false : `SAIPEN 0.x binary not found at ${EXE}`;

test("style writer: the SAIPEN binary reads every key the STYLE button writes", { skip }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "saipen-style-")));
  try {
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(home);
    mkdirSync(project);
    const env = { ...process.env, SAIPEN0_HOME: home, USERPROFILE: home, HOME: home };
    const saipen = (args: string[]) =>
      execFileSync(EXE, args, { cwd: project, env, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    saipen(["init"]);
    const read = () => {
      const parsed = parseSaipenV1(saipen(["json"]));
      assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
      if (!parsed.ok) throw new Error(parsed.error);
      assert.ok(parsed.snapshot.store, "the project has a store");
      return parsed.snapshot;
    };
    const stylePath = join(read().store!, "style.md");
    let text = existsSync(stylePath) ? readFileSync(stylePath, "utf8") : "Answer like a welder.\n";
    for (const [key, value] of [
      ["implementation", "minimal"],
      ["communication", "ultra"],
      ["personality", "ded"],
      ["principles", "rust-first, evidence-first"],
      ["reply_language", "ru"],
      ["max_lines", "8"],
    ] as const) {
      assert.equal(checkSaipenStyleValue(key, value), null, key);
      text = setSaipenStyleKeyInText(text, key, value);
    }
    writeFileSync(stylePath, text);
    const style = read().style;
    assert.ok(style, "saipen json carries the style");
    assert.equal(style.implementation, "minimal");
    assert.equal(style.communication, "ultra");
    assert.equal(style.personality, "ded");
    assert.deepEqual(style.principles, ["rust-first", "evidence-first"]);
    assert.equal(style.replyLanguage, "ru");
    assert.equal(style.maxLines, 8);
    assert.deepEqual(style.warnings, []);

    // Removing a key hands it back to SAIPEN's default.
    writeFileSync(stylePath, setSaipenStyleKeyInText(text, "communication", null));
    assert.notEqual(read().style?.communication, "ultra");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
