import assert from "node:assert/strict";
import { test } from "node:test";
import { zcodeMessagePartSchema } from "@zcode/shared";
import { mapMessageWithParts } from "../src/zcode-protocol/message-mapper.js";

/**
 * T-550 (SRC-395): a failed attachment can be persisted as a `file` part with an
 * empty `url` (no path, no inline content — only `metadata.errorCode`). The ZCode
 * protocol file part requires a non-empty `url`, so the whole session snapshot was
 * rejected with `too_small` at `["messages",0,"parts",N,"url"]` and the session
 * could not be resumed or continued at all ("Auto could not continue: ... Too
 * small: expected string to have >=1 characters").
 *
 * The protocol projection must never emit a file part without a reference, and it
 * must not invent one either: a reference-less attachment keeps its place in the
 * transcript as the same placeholder text the model-facing history already uses.
 */

const REFERENCELESS_FILE_PART = {
  id: "part-file-empty",
  messageID: "msg-550",
  sessionID: "sess-550",
  type: "file",
  mime: "text/plain",
  url: "",
  metadata: {
    errorCode: "attachment_read_failed",
    recoverability: "metadata_only",
    storageKind: "metadata_only",
  },
};

function userMessage(parts: readonly unknown[]) {
  return {
    info: {
      id: "msg-550",
      sessionID: "sess-550",
      role: "user",
      agent: "zcode-agent",
      modelSelection: { providerId: "router", modelId: "SAIFREN" },
      time: { created: 1 },
    },
    parts,
  } as unknown as Parameters<typeof mapMessageWithParts>[0];
}

test("T-550: a reference-less file part cannot break the protocol projection", () => {
  // The live shape: the tail window starts at a user message whose second part is
  // an attachment that failed to read and had no reference to keep.
  const message = userMessage([
    { id: "part-text", messageID: "msg-550", sessionID: "sess-550", type: "text", text: "" },
    REFERENCELESS_FILE_PART,
  ]);

  const mapped = mapMessageWithParts(message);
  assert.equal(mapped.parts.length, 2, "the attachment must keep its place in the transcript");

  const attachment = mapped.parts[1]!;
  const parsed = zcodeMessagePartSchema.safeParse(attachment);
  assert.equal(
    parsed.success,
    true,
    `protocol part must validate, got: ${JSON.stringify(parsed.error?.issues ?? [])}`,
  );
  assert.doesNotMatch(
    JSON.stringify(parsed.error?.issues ?? []),
    /"path":\["url"\].*"code":"too_small"/u,
    "no too_small url issue may survive the projection",
  );
  assert.equal(attachment.type, "text", "a part with no reference is not a file part");
  assert.match(
    attachment.type === "text" ? attachment.text : "",
    /^\[Attached text\/plain: /u,
    "the attachment stays visible as the established placeholder text",
  );
});

test("T-550 control: a file part with a real reference keeps its file shape", () => {
  const message = userMessage([
    {
      id: "part-file-ok",
      messageID: "msg-550",
      sessionID: "sess-550",
      type: "file",
      mime: "text/plain",
      filename: "handoff.md",
      url: "V:/___VAC/_PIC/_Clipboard_stuff/handoff.md",
      metadata: { recoverability: "provider_ready", storageKind: "local_ref" },
    },
  ]);

  const mapped = mapMessageWithParts(message);
  const part = mapped.parts[0]!;
  assert.equal(part.type, "file");
  assert.equal(
    part.type === "file" ? part.url : undefined,
    "V:/___VAC/_PIC/_Clipboard_stuff/handoff.md",
    "a real reference must not be rewritten",
  );
  assert.equal(zcodeMessagePartSchema.safeParse(part).success, true);
});

test("T-550 control: ordinary text parts are untouched", () => {
  const message = userMessage([
    { id: "part-text", messageID: "msg-550", sessionID: "sess-550", type: "text", text: "/goal cc all" },
  ]);

  const mapped = mapMessageWithParts(message);
  const part = mapped.parts[0]!;
  assert.equal(part.type, "text");
  assert.equal(part.type === "text" ? part.text : undefined, "/goal cc all");
});
