import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * T-684 / SRC-512: deletes proceed without a confirmation prompt. Non-delete
 * confirmations (archive, logout, import, discard, remote close) stay intact.
 */
const UI_SRC = join(import.meta.dirname, "../src");

const DELETE_HANDLERS = [
  "DeleteAllArchivedTasksButton.tsx",
  "TaskListItem.tsx",
  "WorkspaceArchivedTasksFlatSection.tsx",
  "zaicode/ZaicodeClearAllSessionsButton.tsx",
  "settings/AutomationsSection.tsx",
  "settings/CommandsSection.tsx",
  "settings/HooksSection.tsx",
  "settings/McpSettingsSection.tsx",
  "settings/ModelProviderSection.tsx",
  "settings/model-provider-section/modelProviderActions.ts",
  "settings/saved-workflows/SavedWorkflowProjectGroup.tsx",
  "settings/saved-workflows/useSavedWorkflowGlobalGroup.ts",
  "settings/SubagentsSection.tsx",
  "settings/SkillsSection.tsx",
  "settings/ZaicodeStorageSettingsSection.tsx",
  "zaicode/ZaicodeDriftMarker.tsx",
  "zaicode/ZaicodeDriftSettings.tsx",
  "zaicode/ZaicodeProjectFolderParts.tsx",
  "WorkspaceSidebarItem.tsx",
] as const;

function source(relativePath: string): string {
  return readFileSync(join(UI_SRC, relativePath), "utf8");
}

const DELETE_SCOPE = new Map<string, readonly string[]>([
  ["settings/AutomationsSection.tsx", ["handleDelete", "handleOffPeakDelete"]],
]);

function handlerBodies(text: string, names: readonly string[]): string[] {
  const lines = text.split("\n");
  return names.map((name) => {
    const marker = `${name} = useCallback(`;
    const start = lines.findIndex((line) => line.includes(marker));
    assert.ok(start >= 0, `handler ${name} is missing`);
    let depth = 0;
    for (let index = start; index < lines.length; index += 1) {
      depth += (lines[index].match(/\{/g)?.length ?? 0) - (lines[index].match(/\}/g)?.length ?? 0);
      if (index > start && depth === 0) return lines.slice(start, index + 1).join("\n");
    }
    assert.fail(`handler ${name} is unterminated`);
  });
}

test("T-684: no delete handler asks for confirmation", () => {
  for (const relativePath of DELETE_HANDLERS) {
    const text = source(relativePath);
    const scoped = DELETE_SCOPE.get(relativePath);
    const bodies = scoped ? handlerBodies(text, scoped) : [text];
    for (const body of bodies) {
      assert.ok(!body.includes("await confirmDialog({"), `${relativePath} still prompts for deletion confirmation`);
      assert.ok(!body.includes("await requestConfirmation({"), `${relativePath} still prompts for deletion confirmation`);
    }
  }
});

test("T-684: Clear All, session delete and evidence delete all run directly", () => {
  const clearAll = source("zaicode/ZaicodeClearAllSessionsButton.tsx");
  assert.match(clearAll, /void handleFullCleanPrompt\(\);/);
  assert.match(clearAll, /await executeCleanup\("ALL_SESSIONS"\);/);

  const middleClick = source("TaskListItem.tsx");
  assert.match(middleClick, /await taskService\.deleteTask\(\s*zaicodeTaskRowDeleteTarget\(\{\s*workspacePath,\s*taskId: task\.taskId,/);

  const evidence = source("zaicode/ZaicodeDriftMarker.tsx");
  assert.match(evidence, /await fileService\.deleteFiles\(\{ paths \}\)/);
  assert.ok(!evidence.includes("confirmDeleteEvidence"));
});

test("T-684: non-delete confirmations are preserved", () => {
  const archive = source("WorkspaceHeaderSections.tsx");
  assert.match(archive, /confirmDialog\(\{\s*title: intl\.formatMessage\(\{ id: "confirmDialog\.taskArchiveTitle"/);
  const logout = source("root/useRootWorkspaceActions.ts");
  assert.match(logout, /requestConfirmation\(\{\s*title: intl\.formatMessage\(\{ id: "logout\.confirm\.title"/);
  const importSettings = source("settings/ZaicodeSessionTextSettings.tsx");
  assert.match(importSettings, /fmt\("zaicode\.sessionText\.settings\.importConfirmTitle"\)/);
  const offPeakCancel = source("settings/AutomationsSection.tsx");
  assert.match(offPeakCancel, /id: "offPeak\.cancel\.title"/);
});
