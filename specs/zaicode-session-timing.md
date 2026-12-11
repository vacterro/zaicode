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
