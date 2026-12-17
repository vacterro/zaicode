import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  deliverZaicodePendingCommand,
  hasZaicodePendingCommand,
  useZaicodeFreshSession,
  useZaicodePendingCommand,
} from "../src/zaicode/zaicodeSaipen.js";

/**
 * T24: the project row START opens a fresh draft and queues `cc` for it. The
 * SubSAIPEN mode hook that used to consume that queue went with SAIPEN 8.x;
 * the SAIPEN strip of the fresh composer now delivers it, once.
 */

const draft = { workspaceIdentity: "id-a", sessionId: null };

beforeEach(() => {
  useZaicodeFreshSession.getState().reset();
  useZaicodePendingCommand.setState({ byWorkspace: {} });
});

test("START: the fresh draft composer sends the queued cc exactly once", () => {
  useZaicodeFreshSession.getState().open("V:/p", "id-a", "cc");
  assert.equal(hasZaicodePendingCommand(useZaicodePendingCommand.getState(), "V:/p", draft), true);
  const sent: string[] = [];
  assert.equal(deliverZaicodePendingCommand("V:/p", draft, (command) => void sent.push(command)), "cc");
  assert.equal(deliverZaicodePendingCommand("V:/p", draft, (command) => void sent.push(command)), null);
  assert.deepEqual(sent, ["cc"]);
});

test("START: a running session or another project never takes the draft's command", () => {
  useZaicodePendingCommand.getState().queue("V:/p", "cc", { workspaceIdentity: "id-a" });
  const sent: string[] = [];
  deliverZaicodePendingCommand("V:/p", { workspaceIdentity: "id-a", sessionId: "running" }, (c) => void sent.push(c));
  deliverZaicodePendingCommand("V:/q", { workspaceIdentity: "id-b", sessionId: null }, (c) => void sent.push(c));
  assert.deepEqual(sent, []);
  assert.equal(hasZaicodePendingCommand(useZaicodePendingCommand.getState(), "V:/p", draft), true);
});

test("START: a refused, rejected or throwing send keeps the command for the next attempt", async () => {
  useZaicodePendingCommand.getState().queue("V:/p", "cc", { workspaceIdentity: "id-a" });
  deliverZaicodePendingCommand("V:/p", draft, () => false);
  assert.equal(useZaicodePendingCommand.getState().peek("V:/p", draft)?.command, "cc");
  deliverZaicodePendingCommand("V:/p", draft, () => {
    throw new Error("composer busy");
  });
  assert.equal(useZaicodePendingCommand.getState().peek("V:/p", draft)?.command, "cc");
  deliverZaicodePendingCommand("V:/p", draft, () => Promise.reject(new Error("host refused")));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(useZaicodePendingCommand.getState().peek("V:/p", draft)?.command, "cc");
  deliverZaicodePendingCommand("V:/p", draft, () => Promise.resolve(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(useZaicodePendingCommand.getState().peek("V:/p", draft), null);
});

test("fresh session: only the shell's own ACK for this request and project confirms it", () => {
  const fresh = useZaicodeFreshSession.getState();
  fresh.open("V:/p", "id-a", null, "origin");
  const id = useZaicodeFreshSession.getState().currentId!;
  assert.equal(fresh.confirmSession("origin"), false, "the origin session is not its own successor");
  assert.equal(fresh.confirmSession({ sessionId: "s1", requestId: id + 1 }), false, "a delayed ACK of another request");
  assert.equal(
    fresh.confirmSession({ sessionId: "s1", requestId: id, workspacePath: "V:/q", workspaceIdentity: "id-b" }),
    false,
    "another project",
  );
  assert.equal(fresh.confirmSession({ sessionId: "s1", requestId: id, workspacePath: "V:/p", workspaceIdentity: "id-a" }), true);
  assert.equal(useZaicodeFreshSession.getState().currentId, null);
});

test("fresh session: a draft that never came drops its queued command and frees the queue", () => {
  const fresh = useZaicodeFreshSession.getState();
  fresh.open("V:/p", "id-a", "cc");
  fresh.open("V:/p", "id-a", null);
  fresh.advance(true);
  assert.equal(useZaicodePendingCommand.getState().peek("V:/p", draft), null, "cc must not land in a later composer");
  assert.equal(useZaicodeFreshSession.getState().request?.command, null, "the next request is published");
});

test("the strip delivers the queue and the sidebar START fills it", () => {
  const src = (path: string) => readFileSync(join(import.meta.dirname, "..", "src", path), "utf8");
  const strip = src("prompt-editor/ZaicodeSaipenControls.tsx");
  assert.match(strip, /deliverZaicodePendingCommand\(workspacePath, \{ workspaceIdentity, sessionId: sessionId \?\? null \}, onCommand\)/);
  assert.match(strip, /if \(!hasPending \|\| disabled \|\| freshRequestOpen\) return;/);
  assert.match(src("WorkspaceSidebarItem.tsx"), /queueZaicodeCommand\(tab\.workspacePath, ZAICODE_SAIPEN_CONTINUE_COMMAND/);
});
