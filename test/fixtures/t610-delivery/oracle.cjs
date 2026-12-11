const path = require("node:path");
const subject = path.join(__dirname, "subject.cjs");
const { classify } = require(subject);
const verdict = classify({ status: "rejected", commandId: "cmd-1", reasonCode: "NO_CAPACITY" });
const pass = verdict.admitted === false && verdict.state === "REJECTED" && verdict.reasonCode === "NO_CAPACITY";
console.log("TAP version 13");
console.log(pass ? "ok 1 - a rejected V4 ACK is not admitted" : "not ok 1 - a rejected V4 ACK is not admitted");
console.log("1..1");
console.log("# tests 1");
console.log(`# pass ${pass ? 1 : 0}`);
console.log(`# fail ${pass ? 0 : 1}`);
console.log("# skipped 0");
console.log("# cancelled 0");
if (!pass) { console.error("# got:", JSON.stringify(verdict)); process.exitCode = 1; }
