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
