// POST-FIX subject: no-delta work types may complete without codeDelta.
const STAGES = ["TURN_COMPLETED","TASK_COMPLETED","TICKET_COMPLETED","GOAL_CLAIMED_COMPLETE","GOAL_VERIFIED_COMPLETE","AUDIT_ACCEPTED","PROJECT_ACCEPTED"];
const REQ = {
  TURN_COMPLETED: [], TASK_COMPLETED: ["codeDelta"],
  TICKET_COMPLETED: ["codeDelta","testsPassed","ticketTerminal"],
  GOAL_CLAIMED_COMPLETE: ["codeDelta","testsPassed","ticketTerminal"],
  GOAL_VERIFIED_COMPLETE: ["codeDelta","testsPassed","buildMatches","ticketTerminal"],
  AUDIT_ACCEPTED: ["codeDelta","testsPassed","buildMatches","ticketTerminal","auditAccepted"],
  PROJECT_ACCEPTED: ["codeDelta","testsPassed","buildMatches","ticketTerminal","auditAccepted"],
};
const NO_DELTA = new Set(["AUDIT_ONLY","DOCUMENTATION","CONFIGURATION","NO_CHANGE_VERIFICATION","BUG_INVALIDATED"]);
const ok = (claim, k) => k === "codeDelta" ? (claim.evidence.codeDelta || NO_DELTA.has(claim.evidence.workType || "IMPLEMENTATION_WORK")) : claim.evidence[k];
function sufficient(claim) { return REQ[claim.stage].every((k) => ok(claim, k)); }
function effective(claim) {
  if (sufficient(claim)) return claim.stage;
  for (let i = STAGES.indexOf(claim.stage) - 1; i >= 0; i--) {
    if (sufficient({ stage: STAGES[i], evidence: claim.evidence })) return STAGES[i];
  }
  return "TURN_COMPLETED";
}
function isVerifiedDone(claim) {
  const stage = effective(claim);
  return (stage === "GOAL_VERIFIED_COMPLETE" || stage === "AUDIT_ACCEPTED" || stage === "PROJECT_ACCEPTED")
    && ok(claim, "codeDelta") && claim.evidence.testsPassed;
}
module.exports = { isVerifiedDone };
