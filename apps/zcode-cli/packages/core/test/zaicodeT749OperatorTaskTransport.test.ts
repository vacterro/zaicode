import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRuntimeGeneratedGoalContinuationText, operatorTaskStartRoute } from "@zcode/shared";
import {
  ProviderEntryOrigins,
  projectIncomingMessageEntries,
} from "../src/runtime/helpers/provider-entry-origins.js";
import { resolveOperatorTaskTransportMetadata } from "../src/runtime/helpers/operator-task-transport.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";
import { formatIncomingMessage } from "../src/system-reminder/incoming-message.js";

/**
 * T-749 / MODE2-38: a mid-turn operator message is a system-reminder
 * PRESENTATION. The authoritative original bytes live in the Host-owned
 * carrier, and the projection names its runnable route so the agent can
 * register the task without reconstructing a single character.
 */

function steerEntry(metadata: Record<string, unknown>): RuntimeMessageEntry {
  return {
    kind: "message",
    message: { role: "user", content: "Задача: сделать AltToSpace плагин" },
    metadata: { source: "real_user", inputPresentation: "user_steer", ...metadata },
  } as RuntimeMessageEntry;
}

test("T-749: the mid-turn reminder names the Host carrier and its exact route", () => {
  const carrier = "V:\\C4D\\.saipen\\cache\\operator-task\\queue_01a24bd1\\operator-task.txt";
  const projected = projectIncomingMessageEntries(
    [steerEntry({ operatorTaskFile: carrier })],
    new ProviderEntryOrigins(),
  );
  const entry = projected[0] as { kind: "attachment"; content: string };
  assert.equal(entry.kind, "attachment");
  assert.match(entry.content, /The user sent a new message while you were working:/);
  assert.match(entry.content, /Operator task transport \(Host-owned, exact original bytes\)/);
  assert.ok(entry.content.includes(carrier), "the carrier path is named");
  assert.equal(
    operatorTaskStartRoute(carrier),
    'saipen start --file "V:\\C4D\\.saipen\\cache\\operator-task\\queue_01a24bd1\\operator-task.txt"',
  );
  assert.match(entry.content, /saipen start --file "V:\\C4D\\/);
  assert.match(entry.content, /Do not paraphrase, translate or reconstruct/);
});

test("T-749 I20: a SAIPEN project without a carrier tells the model to stop, not guess", () => {
  const projected = projectIncomingMessageEntries(
    [steerEntry({ operatorTaskCarrierMissing: true })],
    new ProviderEntryOrigins(),
  );
  const entry = projected[0] as { content: string };
  assert.match(entry.content, /published no operator task carrier/);
  assert.match(entry.content, /Do not reconstruct or paraphrase/);
  assert.match(entry.content, /Report the operator-ingress boundary as blocked/);
});

test("T-749: a non-operator presentation never gets operator task transport guidance", () => {
  const coordinator: RuntimeMessageEntry = {
    kind: "message",
    message: { role: "user", content: "coordinator note" },
    metadata: {
      source: "legacy_synthetic",
      inputPresentation: "coordinator_steer",
      operatorTaskFile: "V:\\p\\.saipen\\cache\\operator-task\\x\\operator-task.txt",
    },
  } as RuntimeMessageEntry;
  const projected = projectIncomingMessageEntries([coordinator], new ProviderEntryOrigins());
  assert.doesNotMatch((projected[0] as { content: string }).content, /Operator task transport/);
});

test("T-749 I16: the provider wrapper stays a presentation, and the body is unchanged", () => {
  assert.equal(
    formatIncomingMessage("plain body", "user_steer"),
    "The user sent a new message while you were working:\nplain body\n\n" +
      "This is how ZCode surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.",
  );
});

test("T-749 I22: the runtime goal continuation is identifiable and must never be sealed", () => {
  assert.equal(
    isRuntimeGeneratedGoalContinuationText(
      "<system-reminder>\nContinue working toward the active session goal.\n\n<untrusted_objective>cc all</untrusted_objective>\n</system-reminder>",
    ),
    true,
  );
  assert.equal(isRuntimeGeneratedGoalContinuationText("<untrusted_objective>do the thing</untrusted_objective>"), true);
  assert.equal(isRuntimeGeneratedGoalContinuationText("Create the AltToSpace plugin"), false);
  assert.equal(isRuntimeGeneratedGoalContinuationText(""), false);
});

test("T-783: a startNow prompt projects the Host carrier's exact route", () => {
  const carrier = "V:\\C4D\\.saipen\\cache\\operator-task\\queue_01a263c9\\operator-task.txt";
  const entry: RuntimeMessageEntry = {
    kind: "message",
    message: { role: "user", content: "Почини логику ZAICODE" },
    metadata: {
      source: "real_user",
      operatorTaskFile: carrier,
      operatorTaskDelivery: { state: "registered", sealed: true },
    },
  } as RuntimeMessageEntry;
  const projected = projectIncomingMessageEntries([entry], new ProviderEntryOrigins());
  const content = String(
    (projected[0] as { message: { content: unknown } }).message.content,
  );
  assert.match(content, /Operator task transport \(Host-owned, exact original bytes\)/);
  assert.ok(content.includes(carrier), "the carrier path is named");
  assert.match(content, /saipen start --file "V:\\C4D\\/);
  assert.doesNotMatch(content, /while you were working/);
});

test("T-783: the initial prompt resolves the carrier from its canonical queue item id", () => {
  const root = mkdtempSync(join(tmpdir(), "saipen-t783-"));
  try {
    const messageId = "queue_01a263c9-87c2-7d13-8a7f-bad0faff5788";
    const directory = join(root, ".saipen", "cache", "operator-task", messageId);
    mkdirSync(directory, { recursive: true });
    const carrier = join(directory, "operator-task.txt");
    writeFileSync(carrier, "Почини логику ZAICODE", "utf8");
    const metadata = resolveOperatorTaskTransportMetadata(root, messageId);
    assert.equal(metadata.operatorTaskFile, carrier);
    assert.equal(metadata.operatorTaskCarrierMissing, undefined);
    const projected = projectIncomingMessageEntries(
      [
        {
          kind: "message",
          message: { role: "user", content: "Почини логику ZAICODE" },
          metadata: { source: "real_user", ...metadata },
        } as RuntimeMessageEntry,
      ],
      new ProviderEntryOrigins(),
    );
    assert.match(
      String((projected[0] as { message: { content: unknown } }).message.content),
      /saipen start --file "/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
