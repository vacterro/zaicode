# Wave 1: durable goal-generation terminal fence

This is the Wave 1 correction of the stale automatic Goal resurrection defect: an
automatic `/goal` write that was admitted (or queued) while generation A was still
running can be promoted after the verifier wrote A as `complete`. Promotion then
calls `applyGoalCommand`, which reads `Boolean(existing)` and unconditionally
`setTarget({ status: "active" })` plus `continueGoalAfterChange`, so a terminal
goal is resurrected as active and model execution restarts from no new human
decision. The goal owner loses its terminal fact; every later resume treats the
dead generation as live work.

## Owner and state

`SessionStorePort` / `session_target` stays the single durable goal owner. No new
owner, no new table, no migration. The durable goal generation identity is the
existing `SessionGoal.targetID`: `setSessionTarget` mints a fresh `randomUUID()`
for every new generation, `updateSessionTargetStatus` mutates status under the
same id, and `cloneSessionTargetForFork` preserves it for forks. A restart
recovers the same generation from the same row.

Provenance stays admission-owned (`input-intent.ts`): the CLI admission
classifies once (`real_user` / `agent_runtime` / `import` / `system` / `unknown`),
derives `humanAuthored`, and never reads a human claim from the wire. Queue
promotion, retry and edit rebuild the SAME classification (`rebuiltInputProvenance`);
they only re-stamp the route. The durable `session_input` ledger carries that
provenance verbatim, and cold recovery (`pending-input-recovery.ts`) reconstructs
it instead of re-guessing.

## Atomic admission boundary

`applyGoalCommand` is the single convergence point of every goal write: the
direct `sendGoalCommand` command, the `sendQueuedNow` promotion, and the
`retryTurn` / `editUserQuery` re-entry. The fence is placed there, so all four
paths share one decision. Admission itself remains serial per session through
`CommandInbox`'s per-command key gate and per-session FIFO gate, and the fence
reads the durable goal row (`record.app.readTarget`) INSIDE that boundary, after
the queue reservation has promoted the item and before the first mutation.

The queue promotion supplies its own held-choice disposition. Selecting one
queued item for immediate promotion already means "keep the rest of the queue",
so `sendQueuedNow` passes `heldQueueDisposition: "keepQueueAndSend"` into
`applyGoalCommand`. Without it a session whose input routing is `choice`
(completed goal + pending queue) refused the promotion with
`heldQueueDispositionRequired` BEFORE the generation fence could answer, and the
stale command never reached the boundary that rejects it.

### Store-level compare-and-apply

The durable half of the fence is a row-conditioned write. `setTarget` and
`updateTargetStatus` accept the generation facts the decision was made against:

- `expectedTargetID` — the generation identity;
- `expectedTargetStatus` — the status observed at decision time;
- `expectedTargetUpdatedAt` — the row's update timestamp.

The SQL `where` clause compares every supplied field, so an interleaved write
on the SAME generation (`active → complete`, `paused → complete`) is refused as
well as a replacement of the generation. A refusal performs no write and returns
the current row (or `null` for a status write), so the caller can detect it and
must not continue execution, emit a prompt, or project a target change. The
facade emits no `recordExternalUserPrompt`, `recordGoalStateChangeReminder`,
or `recordTargetChanged` effect for a refused write.

Admission records the goal generation a command was decided against: the
handler reads the durable row once and stamps `provenance.goalGenerationId` /
`provenance.goalGenerationStatus` on the canonical intent. That stamp is part of
the provenance the ledger already carries, so queue promotion, retry, edit,
restart and replay inherit it verbatim (rebuild only re-stamps the route). The
wire never declares it — it is derived from the durable row, like
`humanAuthored`.

Fence rule, first match wins:

1. A command whose admitted provenance is human-authored (`real_user`) is the
   operator's own decision: it always writes a new generation. `/goal replace`
   and a fresh `/goal <new objective>` keep working against any prior status.
2. An automatic command (not human-authored) that was decided while a
   NON-terminal goal was live is refused once that generation is no longer the
   live one: either it reached a terminal status (`complete`, `budget_limited`)
   or it was replaced by a new generation. Refusal reason
   `guard.goalGenerationTerminal`; `setTarget`, `updateTargetStatus`,
   `continueGoalAfterChange`, model execution and the background continuation are
   never reached, and the durable row is left byte-identical.
3. An automatic command decided against a goal that was ALREADY terminal (the
   Auto Goal tail armed over a finished goal, which deliberately opens the next
   objective) keeps working: the generation matched at admission and its status
   never changed under the command.
4. Anything else keeps today's behavior unchanged.

Refusal is thrown as a typed `V4GoalCompactRejectedError` before the write, so
the existing gateway mapping answers an explicit client-visible refusal (ACK
`failed` with reason `guard.goalGenerationTerminal` and the message) instead of a
silent success. Because the refusal happens before `applyGoalCommand` mutates,
`sendQueuedNow`'s existing `start`-before-`remove` ordering releases the
reservation and leaves the queue item in place: an automatic item is not dropped,
it is durably still queued until a human decision resolves it.

## Event sequence (the one this spec exists to prove)

1. Generation A is the durable goal: `targetID = A`, `status = active`.
2. An automatic `/goal` command is admitted (or queued) while A is active; its
   durable intent records the non-human classification. Restart/replay rebuilds
   the same classification, never an upgraded one.
3. The verifier writes A `complete` (`updateSessionTargetStatus`, same `targetID`).
4. The queued automatic command is promoted through `CommandInbox`.
5. The fence reads the durable row: automatic + terminal A.
6. Explicit refusal. `setTarget` is not called; A stays `complete` with its
   original `targetID`, objective, counters and timestamps; nothing executes.
7. A duplicate delivery of the same `commandId` receives the same at-most-once
   final fact (`CommandInbox` pin + settled LRU + durable transcript lookup).
8. A fresh human `/goal` command is admitted as `real_user`; the fence lets it
   write, and `setSessionTarget` mints a new generation B.
9. After a restart the same automatic provenance/generation binding is recovered;
   authority does not grow, and a still-terminal durable goal keeps refusing.

## Legacy behavior

A legacy command that carries no provenance block is NOT the operator ingress:
the cold-recovery fallback in `pending-input-recovery.ts` currently promotes every
non-prefixed legacy row to `real_user` / `operator_ingress` /
`humanAuthored: true`, which is exactly the authority escalation this wave
removes. The fallback degrades to `unknown` / `unknown` / `humanAuthored: false`
under the same fail-closed rule the live admission already applies, while fresh
manual admission (the normal path) and every already-classified row keep their
current facts. A pre-T-283 row therefore loses its guessed human authority: an
operator resolves it by resending, which real admission classifies as
`real_user`.

## Manual authority

Only the CLI admission boundary can mint human authority, and only from the
command's own origin, never from a producer field. The wire can remove authority,
never assert it. An automatic continuation keeps its own origin forever across
queue promotion, retry, edit, restart and replay.

## Tests

Focused Node test `zaicodeGoalGenerationTerminalFence.test.ts` drives the real
`CommandInbox` plus the real goal handler and promotion path:

1. an automatic queued command arriving after A durable `complete` is refused;
2. A stays `complete` (same `targetID`, objective, counters, timestamps);
3. nothing executes (`setTarget` / `continueActiveTarget` call counts are 0);
4. a fresh human command creates generation B (new `targetID`, active);
5. a duplicate `commandId` is at-most-once and returns the same final fact;
6. restart/replay recovers the same automatic provenance and keeps refusing;
7. a legacy/unknown automatic command does not obtain human authority;
8. normal manual replacement of a non-terminal goal still works;
9. the auto tail over an already-terminal goal is admitted only with a durable
   human ingress newer than the terminal write (`overTerminalHumanInputID` read
   from the `session_input` ledger at admission, never declared on the wire);
10. `resumeGoal` and the legacy `goalSession` `resume` action share one
    status→active decision and refuse to revive a terminal generation without
    that newer ingress;
11. the store's compare-and-apply refuses a write whose `expectedTargetID` no
    longer matches, and a unit-level check proves the interleaved terminal write
    between read and write leaves the durable row untouched;
12. the same-generation race (`A/active → A/complete` between read and write)
    is refused too, because the SQL condition compares the observed status and
    update timestamp as well as the generation id;
13. a status write carries the same expectation, so `A/paused → A/complete`
    between read and resume leaves the row `complete`;
14. a queued goal promotion supplies its own keep-queue disposition, so the
    generation fence — not the held-choice guard — answers a stale promotion
    while the session's input routing is `choice`;
15. the legacy protocol op and the CLI command center read the goal once and
    write with the same expectation, and neither continues execution when the
    store refuses the write.

Existing provenance, command-routing and continuation-authority suites keep their
current cases; the one legacy expectation that asserted the old
non-prefixed-`real_user` upgrade is corrected to the fail-closed fact. No
dependency or migration is added. The `TurnInputProvenance` interface (contracts)
and its zod schema (shared) are extended with an optional `overTerminalHumanInputID`
field — an additive nullable store option, not a breaking schema change. P1 over-
terminal authorization is derived from the durable `session_input` ledger at the
host admission boundary, not from wire declarations (transport may only remove
authority, never assert it). The intent-level restart coverage is what the tests
prove: fence refusal applies when no durable human ingress exists after the
generation's terminal time. The legacy `goalSession` op carries no admission
classification: it is routed through the same decision and refused only when it
would write over an already-terminal generation, while its manual `replace`
semantics for a live goal stay in place behind the store's row-conditioned write.
No live end-to-end run of the auto-tail against a real SQLite `session_input`
ledger was performed in Wave 1; the ledger-derived authorization is proven by
unit-level fixtures with an injected ledger reader.

## Packaged acceptance (Wave 2)

`packages/desktop/scripts/verify-t532-terminal-goal-e2e.cjs` binds the compiled
fence module to the packaged `resources/glm/zcode.cjs` through module-owned
symbols and refusal strings, then re-runs the terminal, replaced, unbound and
reactivation negative controls against that compiled module. The per-module
output and the CLI bundle are separate bundling passes, so byte-identical source
slices are intentionally not used as identity.

The harness launches the packaged app with an isolated profile and workspace,
imports one loopback-only provider through the supported legacy config path, and
submits a real operator turn. The first request proves the packaged executor is
actually wired to the fixture. After the fixture's deterministic retry chain has
been silent for 30 seconds, a second 30-second watch window proves zero new
requests without new human input. Its own SQLite ledger must contain the session.
No paid credential is read. The run kills only its own Electron process tree by
PID.

The current package receipt is
`packages/desktop/dist-accept-t531/win-unpacked/t532-terminal-goal-e2e/t532-terminal-goal-e2e.json`:
Lane A PASS, Lane B PASS, `automaticSendsAfterSettle = 0`, durable ledger present,
and every compiled/package marker present. Lane C stays BLOCKED: real minimize,
occlusion and Chromium background throttling require an isolated authorized
Windows desktop; the quiet harness deliberately disables those throttles and
cannot claim that lane.
