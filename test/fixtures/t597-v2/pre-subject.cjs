// PRE-FIX subject: codeDelta is unconditionally required (the defect).
const STAGES = ["TURN_COMPLETED","TASK_COMPLETED","TICKET_COMPLETED","GOAL_CLAIMED_COMPLETE","GOAL_VERIFIED_COMPLETE","AUDIT_ACCEPTED","PROJECT_ACCEPTED"];
const REQ = {
  TURN_COMPLETED: [], TASK_COMPLETED: ["codeDelta"],
  TICKET_COMPLETED: ["codeDelta","testsPassed","ticketTerminal"],
  GOAL_CLAIMED_COMPLETE: ["codeDelta","testsPassed","ticketTerminal"],
  GOAL_VERIFIED_COMPLETE: ["codeDelta","testsPassed","buildMatches","ticketTerminal"],
  AUDIT_ACCEPTED: ["codeDelta","testsPassed","buildMatches","ticketTerminal","auditAccepted"],
  PROJECT_ACCEPTED: ["codeDelta","testsPassed","buildMatches","ticketTerminal","auditAccepted"],
};
function sufficient(claim) { return REQ[claim.stage].every((k) => claim.evidence[k]); }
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
    && claim.evidence.codeDelta && claim.evidence.testsPassed;
}
module.exports = { isVerifiedDone };
