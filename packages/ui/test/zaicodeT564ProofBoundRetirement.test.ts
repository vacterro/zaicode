// T-564 P0-A (SRC-403): T-563 subscribe "sessionNotFound" used to be read as
// deterministic proof of deletion and retire a live session. It is only this Host's
// answer under the identity it was asked about, so the proof-bound verdict must be
// UNKNOWN — never PROVEN_GONE — and must never authorise retirement on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  sessionExistenceProofFromFault,
  mayRetireSession,
} from "../src/zaicode/zaicodeSessionExistenceProof.js";

const SESSION_NOT_FOUND =
  "Session is not active and not persisted: sess_dca0a253-abb8-483e-9953-f14560189fda " +
  "(fault.subscribe.sessionNotFound)";

test("T-564 P0-A: sessionNotFound is UNKNOWN, not proof of deletion", () => {
  assert.equal(sessionExistenceProofFromFault(SESSION_NOT_FOUND), "UNKNOWN");
  assert.equal(
    sessionExistenceProofFromFault("fault.subscribe.sessionNotFound"),
    "UNKNOWN",
  );
});

test("T-564 P0-A: a bare subscribe fault never authorises retirement", () => {
  const proof = sessionExistenceProofFromFault(SESSION_NOT_FOUND);
  assert.equal(mayRetireSession(proof), false);
  // No fault string in this transport can mint PROVEN_GONE.
  assert.equal(
    sessionExistenceProofFromFault("deleted removed gone fault.subscribe.sessionNotFound"),
    "UNKNOWN",
  );
});

test("T-564 P0-A: named transient faults are RECOVERABLE, not gone", () => {
  assert.equal(sessionExistenceProofFromFault("transport closed"), "RECOVERABLE");
  assert.equal(
    sessionExistenceProofFromFault("fault.subscribe.resumeFailed"),
    "RECOVERABLE",
  );
  assert.equal(sessionExistenceProofFromFault("coordinator_lease_held"), "RECOVERABLE");
  assert.equal(mayRetireSession("RECOVERABLE"), false);
});

test("T-564 P0-A: only an explicit authoritative PROVEN_GONE may retire", () => {
  assert.equal(mayRetireSession("PROVEN_GONE"), true);
  assert.equal(sessionExistenceProofFromFault(null), "UNKNOWN");
  assert.equal(sessionExistenceProofFromFault(""), "UNKNOWN");
  assert.equal(mayRetireSession("UNKNOWN"), false);
});
