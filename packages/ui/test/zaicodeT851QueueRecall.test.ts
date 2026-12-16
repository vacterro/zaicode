import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { AttachmentRef } from "@zcode/shared/zcode-protocol-v4";
import type { EditableQueueItem } from "../src/v4/queuedComposerEdit.js";
import {
  applyComposerRestoreRequest,
  queuedItemComposerContent,
  type ComposerRestoreRequest,
  type ComposerRestoreTarget,
} from "../src/v4/queueComposerRecall.js";

// T-851: ArrowUp in an empty composer takes the newest queued message out of the queue and puts its
// text, attachments and settings back into the composer to be corrected, instead of the inline editor.

const SOURCE = (path: string) =>
  readFileSync(join(import.meta.dirname, "..", "src", path), "utf8").replace(/\r\n/g, "\n");

const ATTACHMENT = { attachmentId: "att-1", fileName: "shot.png", mime: "image/png", bytes: 42 } as unknown as AttachmentRef;

function item(overrides: Partial<EditableQueueItem> = {}): EditableQueueItem {
  return {
    sourceCommandId: "cmd-1",
    queueItemId: "q-1",
    clientId: "client",
    kind: "sendText",
    text: "fix the header",
    attachments: [ATTACHMENT],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 1 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1,
    mode: "build",
    planEnabled: false,
    modelSelection: { providerId: "p", modelId: "m" },
    ...overrides,
  } as EditableQueueItem;
}

function request(overrides: Partial<ComposerRestoreRequest> = {}): ComposerRestoreRequest {
  return {
    requestId: 7,
    sessionId: "s-1",
    workspaceKey: "w-1",
    text: "fix the header",
    attachments: [ATTACHMENT],
    config: { mode: "build" } as ComposerRestoreRequest["config"],
    ...overrides,
  };
}

function target(overrides: Partial<ComposerRestoreTarget> = {}) {
  const calls: string[] = [];
  const t: ComposerRestoreTarget = {
    currentSessionId: "s-1",
    currentWorkspaceKey: "w-1",
    hasDraftContent: false,
    setText: (text) => calls.push(`text:${text}`),
    restoreAttachments: (refs) => {
      calls.push(`attachments:${refs.length}`);
      return true;
    },
    restoreConfig: (config, text) => calls.push(`config:${JSON.stringify(config)}:${text}`),
    afterRestore: (text) => calls.push(`after:${text}`),
    ...overrides,
  };
  return { t, calls };
}

test("a queued message carries its text, attachments and settings back", () => {
  const content = queuedItemComposerContent(item(), { stripAutoGoal: false });
  assert.equal(content?.text, "fix the header");
  assert.deepEqual(content?.attachments, [ATTACHMENT]);
  assert.notEqual(content?.attachments[0], ATTACHMENT, "a copy, never the snapshot's object");
  assert.deepEqual(content?.config, { mode: "build", planEnabled: false, modelSelection: { providerId: "p", modelId: "m" } });
});

test("a goal command comes back with its /goal prefix, a compact intent not at all", () => {
  assert.equal(queuedItemComposerContent(item({ kind: "sendGoalCommand", text: "ship it" }), { stripAutoGoal: false })?.text, "/goal ship it");
  assert.equal(queuedItemComposerContent(item({ kind: "compact" }), { stripAutoGoal: false }), null);
});

test("an item without settings restores no config", () => {
  const content = queuedItemComposerContent(
    item({ mode: undefined, planEnabled: undefined, modelSelection: undefined }),
    { stripAutoGoal: false },
  );
  assert.equal(content?.config, undefined);
});

test("the restore writes text, attachments and settings into an empty composer once", () => {
  const { t, calls } = target();
  assert.equal(applyComposerRestoreRequest(request(), null, t), 7);
  assert.deepEqual(calls, ["attachments:1", "text:fix the header", 'config:{"mode":"build"}:fix the header', "after:fix the header"]);
  assert.equal(applyComposerRestoreRequest(request(), 7, t), 7);
  assert.equal(calls.length, 4, "the same request is never applied twice");
});

test("a restore never overwrites a draft and waits for the editor", () => {
  const busy = target({ hasDraftContent: true });
  assert.equal(applyComposerRestoreRequest(request(), null, busy.t), null);
  assert.deepEqual(busy.calls, []);
  const unmounted = target({ setText: null });
  assert.equal(applyComposerRestoreRequest(request(), null, unmounted.t), null);
  assert.deepEqual(unmounted.calls, []);
});

test("a restore for another task or workspace is not written here", () => {
  const other = target({ currentSessionId: "s-2" });
  assert.equal(applyComposerRestoreRequest(request(), 3, other.t), 3);
  const otherWorkspace = target({ currentWorkspaceKey: "w-2" });
  assert.equal(applyComposerRestoreRequest(request(), 3, otherWorkspace.t), 3);
  assert.deepEqual([...other.calls, ...otherWorkspace.calls], []);
});

test("refused attachments leave the text out too", () => {
  const { t, calls } = target({ restoreAttachments: () => false });
  assert.equal(applyComposerRestoreRequest(request(), null, t), null);
  assert.deepEqual(calls, []);
});

test("SessionPane writes the composer only after the queue confirmed the removal", () => {
  const pane = SOURCE("v4/SessionPane.tsx");
  const recall = pane.slice(pane.indexOf("const recallQueuedItemToComposer"), pane.indexOf("const handleEmptyComposerArrowUp"));
  assert.match(recall, /if \(\(await cancelQueueItem\(item\.queueItemId\)\) !== "cancelled"\) return;/);
  assert.ok(
    recall.indexOf("cancelQueueItem(") < recall.indexOf("setComposerRestoreRequest("),
    "removal first: a message the queue already sent is never duplicated into the composer",
  );
  assert.match(recall, /binding\.sessionId !== sessionId \|\| binding\.workspaceKey !== workspaceKey/);
  assert.match(recall, /stripAutoGoal: isZaicodeProductMode\(\)/);
  assert.match(pane, /composerRestoreRequest=\{composerRestoreRequest\}/);
  assert.match(pane, /onComposerRestoreApplied=\{handleComposerRestoreApplied\}/);
  const disabled = pane.slice(pane.indexOf("      disabled={"), pane.indexOf("      workspacePath={"));
  assert.match(disabled, /queueRecallActiveForCurrentComposer/, "no typing while the message leaves the queue");
});

test("the composer applies the restore with its session-owned attachments and draft settings", () => {
  const composer = SOURCE("v4/ConversationComposer.tsx");
  const effect = composer.slice(composer.indexOf("const appliedComposerRestoreRequestRef"), composer.indexOf("// 新建任务"));
  assert.match(effect, /applyComposerRestoreRequest\(composerRestoreRequest, previous,/);
  assert.match(effect, /restoreAttachments: attachmentsApi\.restoreSessionOwnedAttachments/);
  assert.match(effect, /replaceComposerDraft\(\{/);
  assert.match(effect, /requestAnimationFrame\(applyRequest\)/);
});
