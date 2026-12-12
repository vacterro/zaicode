# ZAICODE session timing

The shared latency ledger derives elapsed time from persisted session evidence.
An operator input identifies a turn. An assistant response is correlated by its
stored parent message ID. Inline guide inputs continue the active turn. Legacy
responses without a parent reference may use the preceding operator input.
An explicit parent that is absent from the transcript leaves ingress unknown.
Synthetic notifications and timeline records do not start operator turns.

```mermaid
flowchart LR
  Input[Operator input] --> Turn[Turn identity]
  Guide[Inline guide] --> Turn
  Response[Stored assistant response] --> Turn
  Turn --> Ledger[Shared timing ledger]
  Ledger --> Capture[Capture and timing summary]
```

Elapsed session time is the union of observed turn intervals. Idle time between
turns is excluded. Parallel and nested measurements cover the same wall time
once. Completed tool durations are also available as a cumulative operation
metric, which can exceed tool wall time. A response completion closes the
observed response envelope. If the final response is incomplete, the envelope
ends at the most recent recorded boundary and remains open.

Message creation is a recorded boundary. Stage coverage requires measurements
of the stage's actual boundaries. Legacy captures without provider dispatch,
first output or tool delivery timestamps leave those gaps unattributed. Replay
derives the same values from the same records without starting a runtime.

The CLI stores bounded model-attempt timing on the existing assistant message
record. The measured provider interval starts at SDK invocation, with the
first content and terminal timestamps supplied by the adapter. Tool result
delivery means availability in the runtime's next-request history. The
persistence acknowledgment and history commit are recorded separately.

Acceptance covers multiple responses, independent turns, inline guide delivery,
overlapping tools and turns, retries, incomplete responses, replay, missing
timestamps and long transcripts.

The conversation projection owns event timestamps and updates the same row at
its terminal boundary. Desktop continuous delivery and mobile replay consume
the same row fields. The renderer subscribes to one clock only while a mounted
row is active and the document is visible. Terminal rows render their stored
duration, and older records without a terminal timestamp display the available
initialization time. Expanding event details exposes the complete timestamps.

## Incomplete observations

An open snapshot cannot establish a lost result. Retain the measured execution
interval and expose pending, running and awaiting-delivery observations. Only
an explicit turn end can establish an open call at turn close or an absent
delivery in an observable source. An older transcript without delivery stamps
must still report the recording gap when closed.

The timing panel shows the latest open response at read time. Refresh reads the
existing session only. It must not start a runtime, expose arguments or infer a
queue timestamp from message creation. Pending parts carry the initialization
time in metadata. Snapshot age is separate from replayable interval totals.

## Admission attribution

A call may wait during pending-part persistence, schedule preparation, a prior
batch, source verification or a concurrency slot. Measure these boundaries
using one process-local monotonic clock per call. Store offsets in tool part
metadata next to the existing call ID. The worker boundary is entry to the
executor for that call, before permission checks. Record actual authorization
wait separately when reported. Never count the period between completion and
result encoding as serialization CPU time. Keep the original initialization,
execution, persistence and history timestamps for compatibility and wall time.
Missing milestones stay unknown, including calls cancelled before dispatch.

Admission stages are pending record, schedule, earlier batch, source check,
start record, worker slot, permission and result encoding. The panel and the
text export list them summed over calls with count, P95 and maximum. Calls can
wait at the same time, so a sum can exceed wall time. A call that has not
started names its current wait: the source check or the tools still running.

## Source check cost

A source identity certifies a verification command for an active goal with a
quality policy. No other command may walk the workspace before it starts. The
check asks only for an authoritative identity, so it stops at the first
limitation that makes the result unusable and reads file names before any
content. The digest cache must hold one complete scan. Scans visit files in a
fixed order, so a smaller cache evicts each entry before its next use.

A workspace above the file cap has no authoritative identity. A goal with a
quality policy stays uncertified there instead of accepting a partial scan.

## Cancellation record

A cancelled turn stores the initiator, the reason and the request time in its
terminal event. The initiator is the operator for Stop and goal pause, a
preemption when another admitted input takes the turn's place, and the host
for shutdown or an abort without a label. An unlabelled abort is never
attributed to the operator. The log line adds whether the queue continues.
The difference between the event time and the request time is stop latency.
