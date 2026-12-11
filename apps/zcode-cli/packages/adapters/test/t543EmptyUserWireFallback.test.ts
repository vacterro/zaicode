import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInputMessage } from "@zcode/contracts";
import { toAiSdkMessages } from "../src/model/transform.js";

// T-543: an attachment-only operator turn is admitted with empty text and
// reaches the runtime as an empty real-user envelope next to a
// prompt-attachment reminder. Providers need a non-empty prompt at the wire,
// but the substitute must describe the empty turn instead of impersonating
// user-authored text: the old "(no content)" made the model reason about a
// phantom user message.

function wireUserContent(messages: ModelInputMessage[]): unknown {
  const [message] = toAiSdkMessages(messages);
  assert.equal(message?.role, "user");
  return (message as { content: unknown }).content;
}

test("an empty user turn is labelled, not sent as '(no content)'", () => {
  const content = wireUserContent([{ role: "user", content: "" }]);

  assert.equal(typeof content, "string");
  assert.ok((content as string).length > 0);
  assert.notEqual(content, "(no content)");
  assert.match(content as string, /carried no text/);
});

test("an attachment-only turn keeps its reminder and never sends '(no content)'", () => {
  const reminder =
    "<system-reminder>Called the Read tool with the following input: " +
    '{"file_path":"SAIHANDOFF_NIGHT_SHIFT.md"}</system-reminder>';
  const messages = toAiSdkMessages([
    { role: "user", content: reminder },
    { role: "user", content: "" },
  ]);

  assert.equal(messages.length, 2);
  assert.equal(messages[0]?.content, reminder);

  const serialized = JSON.stringify(messages);
  assert.doesNotMatch(serialized, /\(no content\)/);
  assert.match(serialized, /SAIHANDOFF_NIGHT_SHIFT\.md/);
  assert.match(JSON.stringify(messages[1]?.content), /carried no text/);
});

test("content that flattens to no wire parts uses the same labelled fallback", () => {
  const content = wireUserContent([
    { role: "user", content: [{ type: "text", text: "" }] },
  ]);

  assert.equal(typeof content, "string");
  assert.notEqual(content, "(no content)");
  assert.match(content as string, /carried no text/);
});

test("real user text reaches the wire unchanged", () => {
  const content = wireUserContent([{ role: "user", content: "fix the build" }]);
  assert.equal(content, "fix the build");
});
