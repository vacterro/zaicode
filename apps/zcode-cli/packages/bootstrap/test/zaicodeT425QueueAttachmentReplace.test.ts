import assert from "node:assert/strict";
import test from "node:test";
import { parseCommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";

// T-425: the replace-attachment OPERATION, not just the core method.
//
// Core proves the two carriers move together, but until `editQueueItem` can
// carry attachments no client can reach that code -- a capability that reports
// success while nothing changed. These cases drive the real handler, so the
// wiring (materialise -> map -> text edit -> replace) is exercised as shipped.

type EditPayload = { queueItemId: string; newText: string; attachments?: unknown };

function harness(options: { queued?: boolean; textAccepted?: boolean; replaceAccepts?: boolean } = {}) {
  const calls: string[] = [];
  const materializedWith: unknown[] = [];
  const replacedWith: Array<{ id: string; refs: unknown; attachments: unknown }> = [];
  const dispatching = options.queued === false ? "reserved" : "queued";

  const app = {
    sessionId: "sess_t425",
    // materializeAttachmentRefsForQueue copies bare local paths into the store
    // and validates committed URIs; here it records and returns a durable ref.
    async readPromptAttachment() {
      return { bytes: new TextEncoder().encode("hello"), mediaType: "text/plain" };
    },
    async writePromptAttachment() {
      return { ref: `zcode-artifact://sess_t425/art-${materializedWith.length + 1}` };
    },
    // Non-image URI refs are decoded through this read on the mapping path, so
    // a text attachment is proven readable before it reaches core.
    async readToolResultArtifact() {
      return { content: "data:text/plain;base64,aGVsbG8=" };
    },
    async editQueueItem(id: string, newText: string) {
      calls.push(`text:${id}:${newText}`);
      return options.textAccepted ?? true;
    },
    async replaceQueueItemAttachments(id: string, refs: unknown, attachments: unknown) {
      calls.push(`attachments:${id}`);
      replacedWith.push({ id, refs, attachments });
      return options.replaceAccepts ?? true;
    },
  };

  const host = {
    getRecord: () => ({ app, traceContext: { traceId: "trace_t425" }, workspace: {} }),
    getQueueItem: () => ({
      sourceCommandId: "cmd_t425",
      kind: "sendText",
      text: "queued",
      attachments: [],
      dispatch: { state: dispatching },
    }),
    logger: { warn() {} },
  };

  return { host: host as any, app, calls, replacedWith, materializedWith };
}

function envelope(payload: EditPayload) {
  return {
    commandId: "cmd_t425",
    clientId: "test",
    sessionId: "sess_t425",
    baseRevision: 1,
    type: "editQueueItem",
    issuedAt: 1,
    payload,
  } as any;
}

const durableRef = {
  ref: "zcode-artifact://sess_t425/existing",
  fileName: "existing.txt",
  mime: "text/plain",
  bytes: 5,
  sha256: "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
};

test("a text-only edit keeps its exact old behaviour: no attachment call at all", async () => {
  const s = harness();
  await NATIVE_HANDLERS.editQueueItem(s.host, envelope({ queueItemId: "q1", newText: "edited" }));

  assert.deepEqual(s.calls, ["text:q1:edited"], "absence must not touch the file set");
  assert.deepEqual(s.replacedWith, []);
});

test("supplied attachments are materialised, mapped and then applied in one edit", async () => {
  const s = harness();
  await NATIVE_HANDLERS.editQueueItem(
    s.host,
    envelope({
      queueItemId: "q1",
      newText: "edited",
      attachments: [{ ...durableRef, ref: "zcode-artifact://sess_t425/new-one" }],
    }),
  );

  assert.deepEqual(s.calls, ["text:q1:edited", "attachments:q1"], "text lands first, then files");
  assert.equal(s.replacedWith.length, 1);
  assert.equal(
    (s.replacedWith[0]!.refs as any[]).length,
    (s.replacedWith[0]!.attachments as any[]).length,
    "core refuses a mapping shorter than the refs, so the handler must keep them parallel",
  );
});

test("an empty array is a real instruction to clear, not an absent field", async () => {
  const s = harness();
  await NATIVE_HANDLERS.editQueueItem(
    s.host,
    envelope({ queueItemId: "q1", newText: "edited", attachments: [] }),
  );

  assert.deepEqual(s.calls, ["text:q1:edited", "attachments:q1"]);
  assert.deepEqual(s.replacedWith[0]!.refs, []);
  assert.deepEqual(
    s.replacedWith[0]!.attachments,
    [],
    "an empty set maps to undefined upstream; dropping it here would leave the old files live",
  );
});

test("a refused attachment replace is reported, not hidden behind the accepted text edit", async () => {
  const s = harness({ replaceAccepts: false });
  await assert.rejects(
    NATIVE_HANDLERS.editQueueItem(
      s.host,
      envelope({ queueItemId: "q1", newText: "edited", attachments: [durableRef] }),
    ),
    /not editable/,
  );
});

test("an unaccepted text edit stops before any attachment write", async () => {
  const s = harness({ textAccepted: false });
  await assert.rejects(
    NATIVE_HANDLERS.editQueueItem(
      s.host,
      envelope({ queueItemId: "q1", newText: "edited", attachments: [durableRef] }),
    ),
    /not editable/,
  );
  assert.deepEqual(s.calls, ["text:q1:edited"], "a refused edit must not move files either");
});

test("a reserved item refuses before materialising anything", async () => {
  const s = harness({ queued: false });
  await assert.rejects(
    NATIVE_HANDLERS.editQueueItem(
      s.host,
      envelope({ queueItemId: "q1", newText: "edited", attachments: [durableRef] }),
    ),
    /reserved/,
  );
  assert.deepEqual(s.calls, [], "nothing may be copied for an item already promised to a dispatch");
});

// The wire schema is the half a client actually talks to: if the field is not
// accepted here, the handler above is still unreachable from a real command.
function parse(payload: unknown) {
  return parseCommandEnvelope({
    commandId: "cmd_wire",
    clientId: "test",
    sessionId: "sess_t425",
    baseRevision: 1,
    type: "editQueueItem",
    issuedAt: 1,
    payload,
  });
}

test("the wire ACCEPTS the attachments through parsing, rather than stripping them", () => {
  assert.equal(parse({ queueItemId: "q1", newText: "edited" }).ok, true);

  // Acceptance alone proves nothing: a plain zod object strips unknown keys
  // silently, so the old schema "accepted" this payload and handed the handler
  // a text-only edit. The field must SURVIVE parsing.
  const replaced = parse({ queueItemId: "q1", newText: "edited", attachments: [durableRef] });
  assert.equal(replaced.ok, true);
  assert.deepEqual(
    replaced.ok ? (replaced.envelope.payload as any).attachments : undefined,
    [durableRef],
    "a stripped attachment set is the silent no-op this whole ticket exists to prevent",
  );

  const cleared = parse({ queueItemId: "q1", newText: "edited", attachments: [] });
  assert.equal(cleared.ok, true);
  assert.deepEqual(
    cleared.ok ? (cleared.envelope.payload as any).attachments : undefined,
    [],
    "the clear instruction is a real value, not an omitted field",
  );
});

test("the wire still refuses a payload with no text, so an old client cannot regress", () => {
  assert.equal(parse({ queueItemId: "q1" }).ok, false);
});
