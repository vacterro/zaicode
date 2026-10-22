import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { describeComposerSendBlocker } from "../src/shortcuts/composerShortcuts.js";
import {
  composerSubmissionBlockReadiness,
  isModelGatedSubmissionBlock,
  resolveComposerSubmissionBlock,
  type ComposerSubmissionBlock,
} from "../src/v4/composer/composerSubmissionConfig.js";
import {
  createDirectCommandGate,
  describeCommandRefusal,
  isMechanicalContinueDraft,
  readReasonCode,
  resolveComposerAdmission,
} from "../src/v4/composer/composerCommandAdmission.js";
import { ZaicodeOutboxCollectGuard } from "../src/zaicode/zaicodeSubOutbox.js";

/**
 * T-412: the composer and the host disagreed about one text.
 *
 * The host admits a recognized continuation (`cc`) as a COMMAND, without a
 * model. The composer gated the same text on a model-shaped gate and answered
 * every reason with "The current message cannot be submitted yet.", so an
 * accepted command was reported to the operator as a refused message.
 */

function sourceOf(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const VIEW = {
  revision: 3,
  providers: [
    {
      providerId: "p1",
      models: [
        {
          modelId: "m1",
          config: { optionSpecs: { reasoningLevel: { values: ["high", "low"] } } },
        },
      ],
    },
  ],
} as never;

const COMPOSER = {
  mode: "yolo",
  planEnabled: false,
  modelSelection: { providerId: "p1", modelId: "m1", options: { reasoningLevel: "high" } },
} as never;

test("T-412: a command passes the model gate; an ordinary message does not", () => {
  // The pre-fix composer applied the model gate to both, which is how an
  // accepted `cc` was reported as a message that "cannot be submitted yet".
  const command = resolveComposerAdmission({
    block: { kind: "model_list_loading" },
    draft: "cc",
    hasAttachments: false,
  });
  assert.equal(command.blocked, false);
  assert.equal(command.readiness, "ready");
  assert.equal(command.isCommand, true);

  const ordinary = resolveComposerAdmission({
    block: { kind: "model_list_loading" },
    draft: "run the tests",
    hasAttachments: false,
  });
  assert.equal(ordinary.blocked, true);
  assert.equal(ordinary.readiness, "model_list_loading");
  assert.equal(ordinary.isCommand, false);

  // Attachments turn the command back into model work.
  const attached = resolveComposerAdmission({
    block: { kind: "model_list_loading" },
    draft: "cc",
    hasAttachments: true,
  });
  assert.equal(attached.blocked, true);

  // A command still needs a live session.
  const deadSession = resolveComposerAdmission({
    block: { kind: "session_not_live" },
    draft: "cc",
    hasAttachments: false,
  });
  assert.equal(deadSession.blocked, true);
  assert.equal(deadSession.readiness, "session_not_live");
});

test("T-412: only the exact continuation token is a command", () => {
  assert.equal(isMechanicalContinueDraft("cc", false), true);
  assert.equal(isMechanicalContinueDraft("  CC  ", false), true);
  assert.equal(isMechanicalContinueDraft("сс", false), true);
  // Attachments turn the input back into model work (host rule).
  assert.equal(isMechanicalContinueDraft("cc", true), false);
  // Not the whole token: prose stays prose.
  assert.equal(isMechanicalContinueDraft("cc all", false), false);
  assert.equal(isMechanicalContinueDraft("cc me the file", false), false);
  assert.equal(isMechanicalContinueDraft("hello", false), false);
});

test("T-412: the model-shaped blocks are the ones a command may ignore", () => {
  const modelGated: ComposerSubmissionBlock[] = [
    { kind: "model_list_loading" },
    { kind: "model_list_unavailable" },
    { kind: "model_list_error" },
    { kind: "no_model_selected" },
    { kind: "model_not_available" },
    { kind: "model_options_unsupported" },
  ];
  for (const block of modelGated) {
    assert.equal(isModelGatedSubmissionBlock(block), true, block.kind);
  }
  // A command still needs a live session and a valid mode.
  for (const block of [
    { kind: "ready" },
    { kind: "session_not_live" },
    { kind: "invalid_mode" },
    { kind: "no_composer" },
  ] as ComposerSubmissionBlock[]) {
    assert.equal(isModelGatedSubmissionBlock(block), false, block.kind);
  }
});

test("T-412: the block keeps the reason the operator can act on", () => {
  assert.deepEqual(resolveComposerSubmissionBlock(COMPOSER, VIEW, "ready"), { kind: "ready" });
  assert.deepEqual(resolveComposerSubmissionBlock(COMPOSER, null, "loading"), {
    kind: "model_list_loading",
  });
  assert.deepEqual(resolveComposerSubmissionBlock(COMPOSER, null, "unavailable"), {
    kind: "model_list_unavailable",
  });
  assert.deepEqual(resolveComposerSubmissionBlock(COMPOSER, null, "error"), {
    kind: "model_list_error",
  });
  assert.deepEqual(
    resolveComposerSubmissionBlock({ mode: "yolo", planEnabled: false }, VIEW, "ready"),
    { kind: "no_model_selected" },
  );
  assert.deepEqual(
    resolveComposerSubmissionBlock(
      {
        mode: "yolo",
        planEnabled: false,
        modelSelection: { providerId: "p1", modelId: "gone", options: { reasoningLevel: "high" } },
      },
      VIEW,
      "ready",
    ),
    { kind: "model_not_available" },
  );
  assert.deepEqual(resolveComposerSubmissionBlock(null, VIEW, "ready"), { kind: "no_composer" });
});

test("T-412: a blocked composer says which step is missing", () => {
  assert.equal(
    describeComposerSendBlocker(composerSubmissionBlockReadiness({ kind: "model_list_loading" })),
    "The model list for this session is still loading. Send again in a moment.",
  );
  assert.equal(
    describeComposerSendBlocker(composerSubmissionBlockReadiness({ kind: "no_model_selected" })),
    "No model is selected for this session. Pick a model before sending a message.",
  );
  assert.equal(
    describeComposerSendBlocker(composerSubmissionBlockReadiness({ kind: "session_not_live" })),
    "This session is not connected yet. Wait for it to come back before sending.",
  );
  // The generic sentence stays only for the case that has no reason yet.
  assert.equal(
    describeComposerSendBlocker(composerSubmissionBlockReadiness({ kind: "invalid_mode" })),
    "The current message cannot be submitted yet.",
  );
});

test("T-412: one command at a time, the duplicate is refused locally", () => {
  const gate = createDirectCommandGate();
  assert.equal(gate.begin("cc"), true);
  assert.equal(gate.pending, "cc");
  // The second click inside the same ACK window is a duplicate, not a turn.
  assert.equal(gate.begin("cc"), false);
  assert.equal(gate.pending, "cc");
  gate.end();
  assert.equal(gate.pending, null);
  assert.equal(gate.begin("cc"), true);
});

test("T-412: a refusal keeps the host's own reason", () => {
  class Refusal extends Error {
    readonly reasonCode = "guard.recognizedContinueAuthorizationExpired";
  }
  assert.equal(
    describeCommandRefusal(new Refusal("The SAIPEN authorization expired. Sign in again.")),
    "The SAIPEN authorization expired. Sign in again.",
  );
  // A reason code without a message is still better than a generic sentence.
  assert.equal(
    describeCommandRefusal({ reasonCode: "guard.recognizedContinueAuthorizationExpired" }),
    "guard.recognizedContinueAuthorizationExpired",
  );
  assert.equal(readReasonCode(new Refusal("x")), "guard.recognizedContinueAuthorizationExpired");
  assert.equal(readReasonCode(new Error("plain")), null);
  assert.equal(describeCommandRefusal("plain"), "The command was refused by the host.");
});

test("T-412: the collect command is only sent when the host accepted it", async () => {
  const packages = [
    { status: "ready", producer: "saihunt", generation: "g1" },
  ] as never;
  const guard = new ZaicodeOutboxCollectGuard();
  const sent: string[] = [];
  // The host refuses: the generation stays deliverable.
  const refused = await guard.collect("ws", packages, (command) => {
    sent.push(command);
    return Promise.resolve(false);
  });
  assert.deepEqual(refused, []);
  assert.equal(sent.length, 1);
  const again = await guard.collect("ws", packages, (command) => {
    sent.push(command);
    return Promise.resolve(false);
  });
  assert.deepEqual(again, []);
  assert.equal(sent.length, 2, "a refused generation must be offered again");

  // The host accepts: the generation is delivered once.
  const accepting = new ZaicodeOutboxCollectGuard();
  const acceptedCommands: string[] = [];
  const first = await accepting.collect("ws", packages, (command) => {
    acceptedCommands.push(command);
    return Promise.resolve(true);
  });
  assert.deepEqual(first, ["saihunt"]);
  const second = await accepting.collect("ws", packages, (command) => {
    acceptedCommands.push(command);
    return Promise.resolve(true);
  });
  assert.deepEqual(second, []);
  assert.equal(acceptedCommands.length, 1, "an accepted generation is never sent twice");
});

test("T-412: the composer exempts a command from the model gate", () => {
  const composer = sourceOf("../src/v4/ConversationComposer.tsx");
  const oracle = sourceOf("../src/v4/composer/composerCommandAdmission.ts");
  // One admission truth: the composer asks the oracle, it does not re-derive
  // the rule. Both the readiness chain and the submit guard use it.
  assert.match(composer, /resolveComposerAdmission\(\{/);
  assert.match(composer, /const submissionBlocked = admission\.blocked/);
  assert.match(composer, /submissionBlockedNow/);
  assert.match(composer, /sendAdmission\.isCommand/);
  assert.equal(/isModelGatedSubmissionBlock/.test(composer), false);
  // The exemption itself lives in the oracle: a model-shaped block does not
  // block a command, every other block still does.
  assert.match(oracle, /isModelGatedSubmissionBlock\(input\.block\) && isCommand/);
  // The command acknowledgement is awaited, and a duplicate is refused.
  assert.match(composer, /const sendResult = await onSendText\(command\)/);
  assert.match(composer, /gate\.begin\(command\)/);
  // A duplicate never reaches the host, so it carries its own reason.
  assert.match(composer, /already on its way/);
  // A host refusal keeps the host's reason: it is re-thrown, not flattened
  // into a bare "false" that the caller can only report generically.
  assert.match(
    composer,
    /direct command refused"[\s\S]{0,200}?throw error;/,
  );
  assert.equal(/direct command refused"[\s\S]{0,200}?return false;/.test(composer), false);
});

test("T-412: the editor does not report a command as sent before the ACK", () => {
  const editor = sourceOf("../src/prompt-editor/ChatPromptEditor.tsx");
  // The promise is returned, not swallowed: a pending ACK is not a success.
  assert.match(editor, /if \(onDirectCommand\) return onDirectCommand\(command\)/);
  assert.equal(/if \(res instanceof Promise\) \{\s*void res;\s*return true;/.test(editor), false);
});

test("T-412: the pane and the composer read the same admission truth", () => {
  const pane = sourceOf("../src/v4/SessionPane.tsx");
  assert.match(pane, /resolveComposerSubmissionBlock\(/);
  assert.match(pane, /submissionBlock=\{composerSubmissionBlock\}/);
  assert.equal(/submissionReady=\{composerSubmissionReady\}/.test(pane), false);
  // The pane still admits a recognized continuation without a model.
  assert.match(pane, /isRecognizedContinueCommand\(text, readyAttachments\)/);
});
