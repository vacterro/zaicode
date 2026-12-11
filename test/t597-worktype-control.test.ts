import test from "node:test";
import { isVerifiedDone } from process.env.T597_SUBJECT!;
const evidence = { codeDelta: false, testsPassed: true, buildMatches: true, ticketTerminal: true, auditAccepted: true, workType: "AUDIT_ONLY" };
test("audit-only DONE is verified without a code delta", () => {
  if (isVerifiedDone({ stage: "GOAL_VERIFIED_COMPLETE", evidence }) !== true) throw new Error("rejected");
});
