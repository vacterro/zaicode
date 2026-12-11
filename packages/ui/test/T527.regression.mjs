import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

/**
 * T-527 regression oracle: a rejected file.text() must surface the user-visible
 * failure message the sibling paths produce, and must not emit an unhandled
 * rejection. The subject's own onChange statement is extracted and executed.
 */
const source = readFileSync("zcode/packages/ui/src/settings/ZaicodeLightsPresets.tsx", "utf8");
const anchor = source.indexOf(".text()");
const start = source.lastIndexOf("void file", anchor);
const end = source.indexOf("}}", anchor);
const stmt = source.slice(start, end).trim().replace(/;$/, "");

async function runSubject() {
  const messages = [];
  let rejection = null;
  const handler = () => {
    rejection = true;
  };
  process.on("unhandledRejection", handler);
  const file = { text: () => Promise.reject(new Error("read failed")) };
  const setMessage = (text) => messages.push(text);
  const importFunc = () => ({ ok: true, message: "Imported" });
  new Function("file", "setMessage", "importZaicodeLightsPresets", `void (${stmt});`)(file, setMessage, importFunc);
  await setImmediate();
  process.removeListener("unhandledRejection", handler);
  return { messages, rejection };
}

test("T-527: a rejected file read surfaces the user-visible failure message", async () => {
  const result = await runSubject();
  assert.equal(result.rejection, null, "no unhandled rejection");
  assert.deepEqual(result.messages, ["That file could not be read."]);
});
