# APPEND_AFTER_CURRENT_TURN: a mid-turn addition, not an interruption

T-579 / SAIHANDOFF MODE 2 P0. The operator's standing requirement:

> "Я бы не хотел прерывать агента когда я аппендю посреди mid turn — не нужно
> выключать прогоны и так далее, а элегантно подсовывать при завершении того или
> иного хода."

The capability already exists in the tree as the **deferred delivery lane**. This
document fixes the names, the owners and the invariant so the lane cannot drift
into the stop-shaped alternative, and pins both with tests.

## Delivery taxonomy (one submission = one lane)

| Lane | Requested by | Owner of the timing | Stops the current turn |
|---|---|---|---|
| `queue` | ordinary Enter/Send in queue mode; `requestedDelivery: "queue"`; Ctrl/⌘+Enter from guide mode | Host promotes one item at a **turn boundary** | never |
| `guide` | ordinary Enter/Send in guide mode; Ctrl/⌘+Enter or modified Send in queue mode | Core injects text inside the current turn at a safe tool boundary | never |
| `startNow` | explicit `sendText` request | Host starts idle work and defers the request when busy | never |

The composer maps a modified send between queue and guide. `sendText` applies
the session routing mode when delivery is unspecified and Core admits the
result at the corresponding boundary. Attachments use the existing deferred
fallback. Stop remains a separate command.

## Steering an already queued input

“Suuna” moves an ordinary queued input into the guide lane of the current turn.
Core owns the transition and records it as `TurnSteerDeliveryChanged`. The item
keeps its ID, text, attachments and queue position. The pending guide can be
edited, removed, or returned to the ordinary queue while it waits for a safe
model-step boundary. The explicit Stop command retains its own behavior.

Core fences a pending item while cancellation or a delivery change is being
persisted. The model loop may consume an earlier eligible guide during that
write. Cancellation therefore removes its target by identity after the write.
Once the model loop takes a guide, a stale projection cannot authorize another
delivery change or cancellation for that guide. Both desktop continuous and
web replayable clients see the result through the existing queue projection.

## The path, hop by hop

1. **Composer** (`packages/ui/src/v4/ConversationComposer.tsx`) sends `sendText`
   with `requestedDelivery` only when the operator asked for something other
   than the session default.
2. **Host admission** (`bootstrap/.../handlers/session-flow.ts`) validates,
   applies the held-queue disposition, and calls `startPromptTurn` with
   `delivery: "start_turn"` plus `queueDelivery: "guide"` **only** for the guide
   lane. There is no `stop`/`abort`/`cancelTurn`/`pauseGoal`/`setAutoDrain(false)`
   call on this path.
3. **Core admission** (`core/src/runtime/methods/steering.ts`) puts the input in
   `activeTurn.pendingInputs` with its admitted delivery. The inline drain only
   ever takes from the **guide subsequence** (`firstInlineGuideIndex`), so a
   queue-delivery append is skipped at every tool boundary and keeps its FIFO
   position.
4. **Turn boundary promotion** (`bootstrap/src/zcode-protocol/v4-bridge.ts`,
   `autoDrainV4QueueIfReady`) runs after the turn settles and only when
   `shouldAutoDrainV4QueueHead` agrees: auto-drain on, head `queued`, session not
   busy, and the goal gate satisfied (`zaicodeQueueDrainsPastGoal` in ZAICODE).
   The promotion is executed as `sendQueuedNow` with `autoDrainPromotion: true`,
   which acquires the promotion lease in **`idle-only`** mode: an automatic
   promotion cannot preempt. A manual "Send now" keeps the `after-current` lease.
5. **Durability** is the existing `session_input` ledger + `pending-input-recovery.ts`;
   no renderer-side append store is introduced.

## Invariant

> A user input admitted while a turn is running is delivered by the next safe
> turn boundary and by nothing else: no stop, no restart, no mid-turn context
> change, no duplicate goal generation.

Deviations that stay correct by design (see the handoff's cases):

- **F (explicit Stop after append):** the queue is paused with
  `pauseOrigin: "user"`, so the append waits for an explicit resume. The append
  never resumes a paused run on its own.
- **G (turn failed):** the queue is paused with `pauseOrigin: "system"` and its
  reason code; the message survives for the operator's decision.
- **H (SAIPEN hard_wait / operator_required):** an append is stored as user
  input; it is not operator ingress and cannot satisfy an authority gate.

## Goal identity across a mid-turn append

The composer registers an Auto Goal intent on every eligible submission
(`ConversationComposer.tsx`, `registerZaicodeGoalIntent({ ..., fresh: true })`).
`fresh` is NOT a new generation by itself:

- The intent id is `project::session::objective`, and an ordinary prompt's
  objective is the shared Auto Goal objective (`cc all`). A second ordinary
  prompt re-derives the same id, and registration returns the existing LIVE
  intent: same goal identity, same continuation budget (T-242), no handback
  clear, no second owner.
- An explicit `/goal <objective>` is genuinely different work with its own id
  and its own budget. That is the operator's fresh-goal action and it stays
  intact.
- The Auto Goal tail is one record per target. A busy append re-stamps it
  (dynamic), never stacking a second tail; its gate refuses to dispatch while a
  goal is open, and refuses a tail armed during a live goal once that goal
  settles (T-524). No extra `/goal cc all` is produced between ordinary tasks.

## Proof

- `core/test/zaicodeAppendAfterCurrentTurn.test.ts` — drives the real
  `drainPendingInput` / `hasInlineGuidePendingInput`: a queue-delivery append is
  not consumed at any number of tool boundaries, while an explicit guide still
  is; three appends keep FIFO.
- `bootstrap/test/zaicodeAppendAfterCurrentTurn.test.ts` — drives the real
  `sendText`: an ordinary busy send hands Core the plain lane
  (`queueDelivery` absent, `intent.requestedDelivery === "queue"`), calls no
  preemption and no `setQueueAutoDrain`; three sends are three admissions with
  their own `commandId`; an explicit guide still steers; a held `choice` session
  refuses an absent disposition and, when kept, still never preempts; only an
  explicit `startNow` while busy also defers.
- `packages/ui/test/zaicodeAppendGoalContract.test.ts` — pins goal identity: an
  ordinary append returns the live intent with its spent budget unchanged, an
  explicit `/goal` objective is a distinct intent, and the tail truth table
  refuses a second goal while one is open and after it settles.

## Known residual

- Turn-boundary **latency** (p50/p95 from settlement to the append's next turn)
  is not measured: it needs a live Host run, and the tree still has no harness
  that drives `autoDrainV4QueueIfReady` end to end (the same residual T-559
  recorded for its T1 scenario).
- No packaged Windows acceptance yet. The append path is verified at the two
  seams that own it, not in a running installed build.
- P1 copy: the queue row still says nothing about *when* it will run. The
  handoff asks for a "Queued for after current turn" state; adding it means a new
  message key in all 34 locales and belongs to the queue panel, not to this
  contract.
