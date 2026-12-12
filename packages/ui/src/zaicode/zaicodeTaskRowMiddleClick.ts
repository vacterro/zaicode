/**
 * T-669: what a middle-click on a task row means.
 *
 * The row used to archive on middle-click, so every stray click grew the
 * archive instead of removing anything. The operator asked for delete. The
 * decision is kept here, as data, so the destructive branch is auditable and
 * testable without a browser: a real task service turns the click into a
 * confirmed delete; without one the old archive behaviour survives rather than
 * silently doing nothing.
 */
export type ZaicodeTaskRowMiddleClick = "ignore" | "delete" | "archive";

export function resolveZaicodeTaskRowMiddleClick(input: {
  productMode: boolean;
  button: number;
  actionsDisabled: boolean;
  hasPendingInteraction: boolean;
  isRenaming: boolean;
  canDelete: boolean;
}): ZaicodeTaskRowMiddleClick {
  if (!input.productMode || input.button !== 1) return "ignore";
  if (input.actionsDisabled || input.hasPendingInteraction || input.isRenaming) return "ignore";
  return input.canDelete ? "delete" : "archive";
}

/**
 * T-813: what a row delete names. The Host resolves a list mutation by task id,
 * path AND workspace identity; a delete without the row's identity matched no
 * row ("列表 mutation 无法解析唯一 source ... matches=0") and the task stayed.
 */
export function zaicodeTaskRowDeleteTarget(input: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string | null;
}): { taskId: string; workspacePath: string; workspaceIdentity?: string } {
  return {
    taskId: input.taskId,
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity?.trim() ? { workspaceIdentity: input.workspaceIdentity } : {}),
  };
}
