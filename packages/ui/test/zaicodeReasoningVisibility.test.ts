import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  isConversationReasoningRowVisible,
  type ConversationReasoningVisibility,
} from "../src/v4/conversationRowContext.js";

const here = fileURLToPath(new URL(".", import.meta.url));

test("T58: internal reasoning stays hidden in the chat timeline even for the first row when the setting is off", () => {
  const off: ConversationReasoningVisibility = {
    messageStreamShowReasoning: false,
    messageStreamFirstReasoningRowId: 7,
  };
  assert.equal(isConversationReasoningRowVisible(7, off), false);
  assert.equal(isConversationReasoningRowVisible(8, off), false);
  const on: ConversationReasoningVisibility = { messageStreamShowReasoning: true };
  assert.equal(isConversationReasoningRowVisible(7, on), true);
  assert.equal(isConversationReasoningRowVisible(8, on), true);
});

test("T58: reasoning settings default off and the share timeline never renders reasoning rows", () => {
  const shared = readFileSync(
    join(here, "..", "..", "..", "packages", "shared", "src", "validationAppSettings.ts"),
    "utf8",
  );
  assert.match(shared, /messageStreamShowReasoning: z\.boolean\(\)\.default\(false\)/);
  assert.match(shared, /messageStreamShowReasoning: false,\s*\n\s*messageStreamShowReasoningMigrationInitialized: true,\s*\n\s*messageStreamShowReasoningDefaultOffMigrationInitialized: true/);
  const settingsPage = readFileSync(join(here, "..", "src", "SettingsPage.tsx"), "utf8");
  assert.equal(settingsPage.includes("messageStreamShowReasoning ?? true"), false);
  assert.match(settingsPage, /const \[messageStreamShowReasoning, setMessageStreamShowReasoning\] = useState\(false\)/);
  const pane = readFileSync(join(here, "..", "src", "v4", "SessionPane.tsx"), "utf8");
  assert.equal(pane.includes("messageStreamShowReasoning ?? true"), false);
  const share = readFileSync(
    join(here, "..", "src", "v4", "ConversationShareReadonlyTimeline.tsx"),
    "utf8",
  );
  assert.match(share, /messageStreamShowReasoning: false/);
  assert.match(share, /case "reasoning":\s*\n\s*return null;/);
  assert.equal(share.includes("ReasoningPresentation"), false);
});
