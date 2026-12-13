import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyQueueActionAck,
  queueActionNeedsReport,
  queuePauseKinds,
  staleAckIsAuthorityBlocked,
} from "../src/v4/queueActionOutcome.js";

/**
 * T-301: "Fix silent or ineffective Queue Resume and Send Now actions when a
 * session is paused by SAIPEN operator-authority enforcement."
 *
 * The operator's evidence: a paused session with two queued messages, every
 * button click producing no visible result. The bug was not the authority gate
 * -- that gate is correct and these tests never weaken it. The bug was the
 * answer: the CLI refusal arrived as an ack, every Queue handler answered it
 * with logger.warn, and the UI never asked the availability projection for
 * permission. So a blocked command stayed queued and looked like a success.
 *
 * These tests pin the two halves separately. One is the reading of an ack:
 * admission, already-resolved, refused, refused-by-authority. The other is
 * which pause the banner is looking at: the QUEUE's scheduling pause or the
 * SESSION's own paused authority. A Queue pause must never be drawn to look
 * like it can authorize a SAIPEN-paused session.
 */

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..", "src");
const source = (path: string): string =>
  readFileSync(join(srcRoot, path), "utf8").replace(/\r\n/g, "\n");

const pane = source("v4/SessionPane.tsx");
const panel = source("v4/ConversationQueuePanel.tsx") + source("v4/ConversationQueuePauseBanner.tsx");

test("A: a paused QUEUE with a live session is runnable -- resume is a real dispatch", () => {
  const kinds = queuePauseKinds({ autoDrain: false, goalStatus: "active" });
  assert.equal(kinds.queuePaused, true, "the queue itself is not draining");
  assert.equal(kinds.sessionPaused, false, "the session is not paused: resume can dispatch");
  assert.equal(classifyQueueActionAck({ status: "accepted" }).kind, "admitted");
});

test("B: a SAIPEN-paused session (hard_wait) is reported as the session's own pause, not the queue's", () => {
  const kinds = queuePauseKinds({ autoDrain: false, goalStatus: "paused" });
  assert.equal(kinds.queuePaused, true);
  assert.equal(kinds.sessionPaused, true);
  // The banner that says the queue was stopped by the operator is not this.
  assert.ok(
    panel.includes("sessionPaused") && panel.includes("chat.queue.sessionPausedNote"),
    "the panel renders the session-paused note beside the queue controls",
  );
  assert.ok(panel.includes("TID_V4_SESSION_PAUSED_NOTE"), "the note is addressable in UI tests");
});

test("C: a running queue with a paused session does not pretend everything is fine", () => {
  const kinds = queuePauseKinds({ autoDrain: true, goalStatus: "paused" });
  assert.equal(kinds.queuePaused, false, "queue scheduling is on");
  assert.equal(kinds.sessionPaused, true, "the session's authority is still paused");
});

test("D: an accepted ack is admission, not proof of execution -- and no toast claims otherwise", () => {
  const outcome = classifyQueueActionAck({ status: "accepted" });
  assert.equal(outcome.kind, "admitted");
  assert.equal(queueActionNeedsReport(outcome), false, "nothing to report on admission");
});

test("E: a refused resume reports its guard instead of dying in logger.warn", () => {
  for (const status of ["rejected", "failed"]) {
    const outcome = classifyQueueActionAck({ status, reasonCode: "guard.queueItemReserved" });
    assert.equal(outcome.kind, "refused");
    assert.equal(outcome.reasonCode, "guard.queueItemReserved");
    assert.equal(queueActionNeedsReport(outcome), true);
  }
  // T-468: stale with a non-authority reasonCode is retryable, not a refusal.
  // It is classified as retryable-stale and is NOT reported to the operator
  // (the caller retries internally with revisionAtDecision).
  const staleOutcome = classifyQueueActionAck({
    status: "stale",
    reasonCode: undefined,
    revisionAtDecision: 5,
  });
  assert.equal(staleOutcome.kind, "retryable-stale", "stale is retryable, not refused");
  assert.equal(staleOutcome.revisionAtDecision, 5, "the fresh base revision is carried through");
  assert.equal(queueActionNeedsReport(staleOutcome), false, "stale is retried, not surfaced as a refusal");
  assert.ok(pane.includes("reportQueueActionRefusal"), "every queue handler reports refusals");
  assert.ok(
    pane.includes("chat.queue.actionBlocked"),
    "the toast names the action and the reason",
  );
});

test("F: send now behind an authority gate is refused-authority AND its button is disabled with the reason", () => {
  const authority = classifyQueueActionAck({
    status: "rejected",
    reasonCode: "guard.recognizedContinueAuthorizationExpired",
  });
  assert.equal(authority.kind, "refused-authority", "this is an authority refusal, not a transient one");
  assert.equal(queueActionNeedsReport(authority), true);
  for (const code of [
    "guard.recognizedContinueWithoutGoal",
    "guard.recognizedContinueResumeFailed",
    "guard.recognizedContinuePlanMode",
    "guard.recognizedContinueBudgetExhausted",
    "guard.recognizedContinueGoalComplete",
    "sendQueuedNowRequiresRunning",
  ]) {
    assert.equal(classifyQueueActionAck({ status: "rejected", reasonCode: code }).kind, "refused-authority");
  }
  assert.ok(
    pane.includes("snapshot?.availability.sendQueuedNow"),
    "the pane reads the availability projection for send now",
  );
  assert.ok(
    panel.includes("disabled={rowLocked || Boolean(sendNowBlockedReason)}"),
    "a blocked send-now button does not offer a click the CLI will refuse",
  );
  assert.ok(
    panel.includes("sendNowBlockedReason") && /chat\.queue\.actionBlocked/.test(panel),
    "the disabled button explains the block in its tooltip",
  );
});

test("G: after a legitimate authorization the same ack is admitted and the button is re-enabled", () => {
  const allowed = classifyQueueActionAck({ status: "accepted" });
  assert.equal(allowed.kind, "admitted");
  // Availability is re-read per snapshot, so a newly authorized session re-enables Suuna.
  assert.ok(
    /snapshot\?\.availability\.sendQueuedNow/.test(pane) && /sendNowBlockedReason = null/.test(panel),
    "blocked is derived, never sticky state",
  );
  // The promotion behind the gate still admits the bare `cc` mechanically.
  const continueSource = source("v4/queueActionOutcome.ts");
  assert.ok(continueSource.includes("guard.recognizedContinueAuthorizationExpired"));
});

test("H: a duplicate click cannot mint a second dispatch", () => {
  assert.ok(pane.includes("pendingSendNowQueueItemIdRef"), "the pane keeps the pending id");
  assert.ok(
    pane.includes("if (pendingSendNowQueueItemIdRef.current !== null) return;"),
    "a click while an ACK is outstanding is dropped",
  );
  assert.ok(
    panel.includes("sendNowPendingQueueItemId === item.queueItemId"),
    "the row itself is locked while the dispatch is in flight",
  );
  const duplicate = classifyQueueActionAck({ status: "duplicate", reasonCode: "queue.itemMissing" });
  assert.equal(duplicate.kind, "already-resolved", "the CLI noop path is a factual answer, not a failure");
  assert.equal(queueActionNeedsReport(duplicate), false);
});

test("I: a refusal keeps the queued item, its attachments and its order", () => {
  // Reported, never removed: the classifier's answer to a refusal is information.
  assert.equal(queueActionNeedsReport(classifyQueueActionAck({ status: "rejected", reasonCode: "fault.command.queuePromotionCommitFailed" })), true);
  assert.ok(panel.includes("data-v4-queue-item-attachments"), "the attachment badge stays on the row");
  // T-419 之后 title 是逐项 map（耐久副本不带后缀），文件名仍在 title 里可读。
  assert.ok(panel.includes("attachment.fileName"), "attachment names survive a refusal");
});

test("J: a project switch keeps the paused facts of the session it switches to", () => {
  // sessionPaused is derived from the live snapshot per render, never cached in state.
  assert.ok(
    /sessionPausedForQueue = queuePauseKinds\(\{/.test(pane) &&
      /goalStatus: snapshot\?\.goal\?\.status \?\? null/.test(pane),
    "the pause kind follows the projection of the current session",
  );
  const other = queuePauseKinds({ autoDrain: false, goalStatus: "active" });
  assert.equal(other.sessionPaused, false, "another project's active session is not drawn as paused");
});

test("K: no queue refusal is silent", () => {
  for (const ack of [
    { status: "rejected", reasonCode: "guard.queuePromotionBusy" },
    { status: "rejected", reasonCode: "guard.recognizedContinueSessionBusy" },
    // T-468: stale is retried, so it is NOT in the "must report" set.
    { status: "failed", reasonCode: undefined },
  ]) {
    const outcome = classifyQueueActionAck(ack);
    assert.equal(queueActionNeedsReport(outcome), true, `${ack.status} is reported`);
    assert.equal(outcome.reasonCode, ack.reasonCode ?? ack.status, "the fallback names the status itself");
  }
  for (const handler of ["sendQueuedNow", "setAutoDrain", "resumeGoal"]) {
    assert.ok(
      new RegExp(`dispatchCommand\\(\\s*"${handler}"`).test(pane),
      `${handler} still dispatches`,
    );
  }
  assert.ok(
    pane.includes("reportQueueActionRefusal(intl.formatMessage({ id: \"chat.queue.resume\" }), ack)"),
    "queue resume and goal resume both report through the same reporter",
  );
  // The old silent endings are gone.
  for (const silent of [
    "logger.warn(`[v4-pane] sendQueuedNow 被拒绝",
    "logger.warn(`[v4-pane] 恢复暂停队列被拒绝",
    "logger.warn(`[v4-pane] resumeGoal 被拒绝",
  ]) {
    assert.ok(!pane.includes(silent), `${silent} no longer swallows the refusal`);
  }
});

test("L: no false success notification", () => {
  assert.equal(queueActionNeedsReport(classifyQueueActionAck({ status: "accepted" })), false);
  assert.equal(queueActionNeedsReport(classifyQueueActionAck({ status: "noop" })), false);
  // The reporter only toasts inside a refusal branch.
  const reportStart = pane.indexOf("const reportQueueActionRefusal");
  const toastAt = pane.indexOf("toast(", reportStart);
  const guardAt = pane.indexOf("if (!queueActionNeedsReport(outcome)) return;", reportStart);
  assert.ok(reportStart > 0 && toastAt > guardAt, "the toast sits behind the refusal guard");
  // Suuna's telemetry no longer claims a projection it cannot see.
  assert.ok(
    !/action: "send_now"[\s\S]{0,400}resultSource: "authority_ack"/.test(panel),
    "send now reports the dispatch it made, not an authority ack",
  );
});

/* ───────────────────────────────────────────────────────────── T-468 ── */
/**
 * T-468: "Suuna pole rakendatud: proto.staleRevision" — the Estonian UI refusal
 * for Send Now is a recoverable optimistic-concurrency conflict, not a terminal
 * refusal. The CLI returns `stale` with `revisionAtDecision` = the CLI's current
 * revision; the pane must retry with that revision, bounded to 3 attempts.
 *
 * These tests pin:
 *   - stale is classified as retryable-stale (not refused)
 *   - stale with an authority guard code is a hard stop (staleAckIsAuthorityBlocked)
 *   - the retry loop is present (queuePromotionCas) and gated by session identity
 *   - retries are bounded (3 attempts, exhausted → report)
 *   - the pending lock prevents duplicate dispatches
 */

test("T-468-M1: stale status is classified as retryable-stale, not refused", () => {
  const outcome = classifyQueueActionAck({ status: "stale", revisionAtDecision: 42 });
  assert.equal(outcome.kind, "retryable-stale");
  assert.equal(outcome.revisionAtDecision, 42);
  assert.equal(queueActionNeedsReport(outcome), false, "stale is retried, not surfaced");
});

test("T-468-M2: stale with no revisionAtDecision is classified but NOT retried", () => {
  const outcome = classifyQueueActionAck({ status: "stale" });
  assert.equal(outcome.kind, "retryable-stale");
  // T-468 REVIEW finding: a missing revision is NOT synthesized into 0.
  assert.equal(outcome.revisionAtDecision, undefined, "missing revision stays absent, not fabricated as 0");
  // The handler must report this, not retry with a false base.
  assert.ok(pane.includes("ack.revisionAtDecision === undefined"), "the missing-revision guard is present before retry");
  assert.ok(pane.includes("canRetry"), "the handler gates retry on revision presence");
});

test("T-468-M3: authority-guard stale is a hard stop, not retried", () => {
  for (const code of [
    "guard.recognizedContinueAuthorizationExpired",
    "guard.recognizedContinueSaipenValve",
    "guard.recognizedContinueSaipenOperator",
    "sendQueuedNowRequiresRunning",
  ]) {
    assert.equal(
      staleAckIsAuthorityBlocked({ status: "stale", reasonCode: code }),
      true,
      `${code} must block retries`,
    );
  }
  // Non-authority stale (e.g. concurrent config change) is retryable.
  assert.equal(
    staleAckIsAuthorityBlocked({ status: "stale", reasonCode: "guard.revisionBehind" }),
    false,
    "a non-authority stale is retried",
  );
  // Non-stale status is never authority-blocked (it goes through classifyQueueActionAck).
  assert.equal(
    staleAckIsAuthorityBlocked({ status: "rejected", reasonCode: "guard.queuePromotionBusy" }),
    false,
    "only stale acks are checked here",
  );
});

test("T-468-M4: the retry uses revisionAtDecision as the fresh base", () => {
  assert.ok(
    pane.includes("baseRevision = ack.revisionAtDecision"),
    "the first retry seeds baseRevision from revisionAtDecision",
  );
  assert.ok(
    pane.includes("baseRevision = retryAck.revisionAtDecision"),
    "each subsequent retry updates baseRevision from the latest stale ack",
  );
});

test("T-468-M5: retries are bounded to 3 total attempts", () => {
  // dispatchConfigCas uses `for (let attempt = 0; attempt < 3; ...)` — the
  // same pattern is used by queuePromotionCas for consistency.
  const loopMatch = pane.match(/for \(let attempt = \d; attempt < 3; attempt\+\+.*\)/);
  assert.ok(loopMatch, "queuePromotionCas uses a 3-attempt bounded loop like dispatchConfigCas");
  // The initial dispatchCommand("sendQueuedNow") plus 2 retry attempts = 3 total.
  assert.ok(
    pane.includes("attempt < 3"),
    "the retry loop is bounded to 3 attempts",
  );
  assert.ok(
    pane.includes("连续 stale，放弃重试"),
    "retry exhaustion logs a clear warning",
  );
});

test("T-468-M6: session identity guard aborts retry across session switches", () => {
  assert.ok(
    pane.includes("current.sessionId !== sessionId"),
    "queuePromotionCas checks session identity before each retry",
  );
  assert.ok(
    pane.includes("guard.sessionIdentityChanged"),
    "an identity mismatch is reported as an authority guard, not silently dropped",
  );
});

test("T-468-M7: queue item existence is re-checked before each retry", () => {
  assert.ok(
    pane.includes("resolveEditableQueueItem") || pane.includes("current.queue.items.some"),
    "queuePromotionCas re-checks the item still exists before retrying",
  );
});

test("T-468-M8: the pending lock prevents duplicate dispatches during retry", () => {
  assert.ok(
    pane.includes("pendingSendNowQueueItemIdRef.current !== null"),
    "the lock is checked before dispatching",
  );
  assert.ok(
    pane.includes("setPendingSendNowQueueItemId(null)"),
    "the lock is cleared on completion of all retries",
  );
});

test("T-468-M9: handleSendQueuedNow delegates stale to queuePromotionCas", () => {
  // The handler should NOT report stale directly — it delegates to the CAS retry.
  // T-468 REVIEW fix: stale without revisionAtDecision is also NOT retried.
  // The retry condition spans multiple lines (canRetry const), so check parts.
  assert.ok(
    pane.includes("ack.status === \"stale\" &&"),
    "handleSendQueuedNow checks for stale status before delegating",
  );
  assert.ok(
    pane.includes("!staleAckIsAuthorityBlocked(ack)"),
    "handleSendQueuedNow checks authority block before delegating retry",
  );
  assert.ok(
    pane.includes("ack.revisionAtDecision !== undefined"),
    "handleSendQueuedNow also gates retry on revisionAtDecision presence (REVIEW fix)",
  );
  assert.ok(
    pane.includes("queuePromotionCas"),
    "the retry function is named and wired",
  );
});
