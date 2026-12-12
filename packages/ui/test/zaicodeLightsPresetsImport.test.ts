import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

/**
 * T-527: the presets import read reports its failure instead of swallowing it.
 * The test drives the component's own onChange statement with a File whose
 * text() rejects, so a regression in the catch branch fails here and not only
 * on a user's machine.
 */

const source = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "settings", "ZaicodeLightsPresets.tsx"),
  "utf8",
);

/** The exact statement the <input type="file"> onChange runs. */
function subjectImportStatement(): string {
  const anchor = source.indexOf(".text()");
  assert.ok(anchor > 0, "the import no longer reads the picked file through .text()");
  const start = source.lastIndexOf("void file", anchor);
  assert.ok(start > 0, "the import no longer starts with void file");
  const end = source.indexOf("}}", anchor);
  assert.ok(end > anchor, "the import statement is not closed where it was");
  return source.slice(start, end).trim().replace(/;$/, "");
}

/** Run the subject's own statement against a rejecting File, capturing its effects. */
async function runSubjectImport() {
  const messages: string[] = [];
  let rejection: unknown = null;
  const onRejection = (error: unknown): void => { rejection = error; };
  process.on("unhandledRejection", onRejection);
  const file = { text: () => Promise.reject(new Error("read failed")) };
  const setMessage = (text: string): void => void messages.push(text);
  const importZaicodeLightsPresets = (): { ok: boolean; message: string } => ({ ok: true, message: "Imported 1 preset." });
  const fmt = (id: string) => id === "zaicode.settings.lightsPreset.fileUnreadable" ? "That file could not be read." : id;
  const run = new Function(
    "file",
    "setMessage",
    "importZaicodeLightsPresets",
    "fmt",
    `void (${subjectImportStatement()});`,
  );
  run(file, setMessage, importZaicodeLightsPresets, fmt);
  await setImmediate();
  process.removeListener("unhandledRejection", onRejection);
  return { messages, rejection };
}

test("T-527: a rejected file read surfaces the user-visible failure message", async () => {
  const { messages, rejection } = await runSubjectImport();
  assert.equal(rejection, null, "the rejection is not left unhandled");
  assert.deepEqual(messages, ["That file could not be read."], "the failure message the sibling paths produce is visible");
});
