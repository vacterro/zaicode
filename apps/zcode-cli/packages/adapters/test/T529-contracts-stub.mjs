// Minimal stand-in for the one runtime export the subject imports from
// `@zcode/contracts`. It carries the upstream body verbatim
// (apps/zcode-cli/packages/contracts/src/tools/target.ts, the T-478 rule) so the
// measured subject sees the same decision it sees in production; the heavy
// package index (zod, shared, every interface) is not part of this surface.
export function nextGoalPauseOrigin(input) {
  if (input.status !== "paused") return null;
  if (input.requested === "operator" || input.existing === "operator") return "operator";
  if (input.requested === "system") return "system";
  return null;
}
