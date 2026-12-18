# Queue pause provenance: who closed the gate, and why

T-559 / SAIHANDOFF MODE 2 problem B. `queue.autoDrain === false` is not one
state, but every producer used to close the gate the same way — with no reason —
and the projection defaulted the missing provenance to `manual` / `user`. The
operator then read "the queue is paused" (generic) or, worse, "you stopped the
current response" for an interruption nobody asked for, and the recovery policy
was handed an operator verdict that never existed.

## Owner

Unchanged and single: the runtime's `queueAutoDrain` bit, persisted in
`session_entry` by `queue-state-persistence.ts`, published to the v4 projection
as `QueueAutoDrainChanged`. The projection is not an owner; it only carries the
provenance it was given. Recovery (`zaicodeQueueAutoResume`) reads that
provenance to classify the pause.

## Contract: a pause states its own provenance

| Producer | Sample | pauseOrigin | pauseReason | pauseReasonCode |
|---|---|---|---|---|
| Operator Stop (`session-flow.stop`) | user presses Stop | `user` | `stopped` | `operator_stopped` |
| Operator Pause (v4 `setAutoDrain false`) | user presses Pause | `user` | `manual` | `operator_paused` |
| Turn error (`onTurnError`) | model/tool failure | `system` | `error` | from the failure |
| Cancelled turn with queued work (`onTurnComplete`) | app exit, session teardown, system preemption | `system` unless an operator fact already exists | `error` | — |
| Interrupted background compact | compact aborted/failed | `system` | `system_error` | — |

Two rules make this safe:

1. **The operator writes first and cannot be overwritten.** `session-flow.stop`
   writes `stopped`/`user` BEFORE aborting, so `onTurnComplete`'s
   `pauseReason !== "stopped"` guard skips; and the projection's
   `onQueueAutoDrainChanged` refuses to downgrade an existing operator pause
   into a system one (`isCurrentOperator && !isIncomingOperator` → no delta).
2. **Nobody else may claim the operator.** A cancel that no operator gesture
   proved is written as `system`/`error`, which is exactly the recoverable
   classification the auto-resume policy already understands. A genuine Stop
   stays `permanent`: it is never resumed behind the operator's back.

Unattributed pauses from older builds (no `pauseOrigin`, reason `manual`) remain
`operator_required` and are NOT auto-resumed — fail closed, never invent consent.

## UI

`ConversationQueuePanel` chooses the banner text by provenance first: a
`system` origin renders the "the queue was paused because the response failed"
wording, never the operator's "you stopped it" wording. The panel still renders
its own reason code next to the text, so an unknown-origin legacy pause stays
visibly unexplained instead of being blamed on a person.

## Verification

`apps/zcode-cli/packages/bootstrap/test/zaicodeQueuePauseProvenance.test.ts`
drives the real `stop` handler, the real `startManualCompact`, and the real
`ProductProjection`:

- pre-fix: 3 of 4 fail (stop writes no reason; a failed compact writes no
  reason; a non-operator cancel is attributed to the operator);
- post-fix: 4 of 4 pass, and the operator-precedence guard (4th case) stays
  green in both runs — it is the invariant, not the fix.

## Send one queued message after Stop

An idle session with queued items offers **Run now** on each available row.
While a turn runs, ordinary rows offer **Guide** and **Interrupt & run now**.
The host still blocks promotion during compaction.

Desktop and remote clients use the same command and host-owned queue:

```text
Run now → sendQueuedNow (idleOnly) → idle-only foreground lease
        → reserve the selected item → admit it → commit its removal
```

The host promotes the selected item with its original input ID, model intent,
and attachments. A normal message leaves any goal pause and remaining queue
policy in place. If another turn starts first, the host refuses the command and
keeps the item available. A stale-revision retry carries the same idle-only
intent. The optional `sendQueuedWhenIdle` availability field advertises the
new action to updated clients. Older callers retain the running-turn
`sendQueuedNow` availability and legacy interrupt behavior.

Acceptance covers an attachment on a held row, one provider delivery, a second
row still held, and a busy runtime refusing an idle-only request.

## Known residual

The handoff's T1 (five queued items promoted automatically, one turn each,
zero manual resumes, through the live Host) was NOT executed in this pass: it
needs a Host integration harness that drives `sendQueuedNow` with
`autoDrainPromotion` over real `sendText` items, and no such harness exists in
the tree yet. What is proven here is the provenance contract above plus the
existing policy suites (`zaicodeT301QueuePause`,
`zaicodeFalseManualQueuePauseRedAcceptance`, `zaicodeQueueRecoveryIntegrity`,
`zaicodeP0ContinueRecoveryMatrix`, `zaicodeT419QueueDrainAfterResume`).
