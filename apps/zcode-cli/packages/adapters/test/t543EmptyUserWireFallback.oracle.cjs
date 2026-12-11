// Native SAIPEN regression oracle for T-543: an attachment-only operator turn
// reaches the model as the literal "(no content)".
//
// The measured subject is `../src/model/transform.ts` and nothing else. Its
// seven runtime imports are replaced with faithful stubs because the SAIPEN
// execution sandbox carries no node_modules; each replacement is anchored by an
// exact-match count so a future edit to the import block fails loudly instead
// of silently measuring a different module. Node builtins only.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { stripTypeScriptTypes } = require("node:module");
const path = require("node:path");
const test = require("node:test");

const SUBJECT = path.resolve(__dirname, "../src/model/transform.ts");

const STUBS = {
  ai: "",
  contracts: `const ModelErrorCode = { InvalidModelRequest: "INVALID_MODEL_REQUEST" };
function modelMessageContentToText(content) {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).filter(Boolean).join("\\n\\n");
}`,
  errors: `class AiSdkModelAdapterError extends Error {
  constructor(code, message, options) {
    super(message);
    this.code = code;
    this.options = options;
  }
}`,
  anthropicReasoning: "const providerOptionsForReasoningBlock = () => undefined;",
  toolResultMedia: `const shouldTextifyStructuredToolResults = () => false;
const toStructuredToolResultText = () => "";
const undeliverableFrameReferenceText = () => undefined;
const toToolResultMediaUserParts = () => [];
const toolResultHasVideoMedia = () => false;`,
  mediaPolicy: `const dataUrlToDataContent = () => undefined;
const unsupportedInputMediaText = () => undefined;`,
  systemCompat: "const normalizeOpenAiCompatibleSystemMessages = (messages) => messages;",
};

const REPLACEMENTS = [
  [/^import \{ type ModelMessage as AiSdkModelMessage, type ToolResultPart \} from "ai";\r?$/m, STUBS.ai],
  [/^import \{[\s\S]*?\} from "@zcode\/contracts";\r?$/m, STUBS.contracts],
  [/^import \{ AiSdkModelAdapterError \} from "\.\/errors\.js";\r?$/m, STUBS.errors],
  [
    /^import \{ providerOptionsForReasoningBlock \} from "\.\/anthropic-reasoning-metadata\.js";\r?$/m,
    STUBS.anthropicReasoning,
  ],
  [/^import \{[\s\S]*?\} from "\.\/tool-result-media-projection\.js";\r?$/m, STUBS.toolResultMedia],
  [/^import \{ dataUrlToDataContent, unsupportedInputMediaText \} from "\.\/media-transform-policy\.js";\r?$/m, STUBS.mediaPolicy],
  [
    /^import \{ normalizeOpenAiCompatibleSystemMessages \} from "\.\/system-message-compat\.js";\r?$/m,
    STUBS.systemCompat,
  ],
];

function loadSubject() {
  let source = readFileSync(SUBJECT, "utf8");
  for (const [pattern, stub] of REPLACEMENTS) {
    const found = [...source.matchAll(new RegExp(pattern.source, pattern.flags + "g"))];
    assert.equal(found.length, 1, "the measured import block moved: " + pattern.source);
    source = source.replace(pattern, stub);
  }
  const code = stripTypeScriptTypes(source, { mode: "strip" });
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const subjectModule = loadSubject();

test("T-543: an empty user turn is labelled, not sent as '(no content)'", async () => {
  const { toAiSdkMessages } = await subjectModule;
  const [message] = toAiSdkMessages([{ role: "user", content: "" }]);

  assert.equal(message.role, "user");
  assert.equal(typeof message.content, "string");
  assert.ok(message.content.length > 0, "providers still need a non-empty prompt");
  assert.notEqual(message.content, "(no content)", "the model must not read a phantom user message");
  assert.match(message.content, /carried no text/);
  assert.match(message.content, /^<system-reminder>/);
});

test("T-543: an attachment-only turn keeps its reminder and never sends '(no content)'", async () => {
  const { toAiSdkMessages } = await subjectModule;
  const reminder =
    "<system-reminder>Called the Read tool with the following input: " +
    '{"file_path":"SAIHANDOFF_NIGHT_SHIFT.md"}</system-reminder>';
  const messages = toAiSdkMessages([
    { role: "user", content: reminder },
    { role: "user", content: "" },
  ]);

  assert.equal(messages.length, 2);
  assert.equal(messages[0].content, reminder);
  const serialized = JSON.stringify(messages);
  assert.doesNotMatch(serialized, /\(no content\)/);
  assert.match(serialized, /SAIHANDOFF_NIGHT_SHIFT\.md/);
  assert.match(JSON.stringify(messages[1].content), /carried no text/);
});

test("T-543: content that flattens to no wire parts uses the same labelled fallback", async () => {
  const { toAiSdkMessages } = await subjectModule;
  const [message] = toAiSdkMessages([
    { role: "user", content: [{ type: "text", text: "" }] },
  ]);

  assert.equal(typeof message.content, "string");
  assert.notEqual(message.content, "(no content)");
  assert.match(message.content, /carried no text/);
});

test("T-543: real user text reaches the wire unchanged", async () => {
  const { toAiSdkMessages } = await subjectModule;
  const [message] = toAiSdkMessages([{ role: "user", content: "fix the build" }]);
  assert.equal(message.content, "fix the build");
});
