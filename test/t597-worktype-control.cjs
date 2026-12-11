const path = require("node:path");
const subject = path.join(__dirname, "fixtures", "t597-pre", "subject.cjs");
const { isVerifiedDone } = require(subject);
const evidence = { codeDelta: false, testsPassed: true, buildMatches: true, ticketTerminal: true, auditAccepted: true, workType: "AUDIT_ONLY" };
const actual = isVerifiedDone({ stage: "GOAL_VERIFIED_COMPLETE", evidence });
const pass = actual === true;
console.log("TAP version 13");
console.log(pass ? "ok 1 - audit-only DONE is verified without a code delta" : "not ok 1 - audit-only DONE is verified without a code delta");
console.log("1..1");
console.log("# tests 1");
console.log(`# pass ${pass ? 1 : 0}`);
console.log(`# fail ${pass ? 0 : 1}`);
console.log("# skipped 0");
console.log("# cancelled 0");
if (!pass) { console.error("# got:", actual); process.exitCode = 1; }
