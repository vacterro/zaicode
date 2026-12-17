# Automatic goal admission: one pending operation per logical intent

T-558 / SAIHANDOFF MODE 2. This closes the observable defect where the queue held
three identical `goal cc all` rows for ONE pending goal decision, and the
matching defect where an automatic producer re-issued a goal that was already
open.

## What the operator saw, and what actually happened

The queue renders a typed goal row through `splitZaicodeAutoGoal(item.text)`. A
typed `sendGoalCommand` reaches the queue as `goalCommandQueueText(displayText,
objective)`, and the automatic producers pass `displayText: "/goal cc all"` —
which is byte-identical to the literal `ZAICODE_AUTO_GOAL_SUFFIX`. So every
typed goal row for the same objective renders as the same bare `goal` chip with
an empty body, and three producers looked like three identical commands.

They were three DIFFERENT commands. Each automatic producer mints its own
`commandId`:

| Producer | Where it dispatches | commandId |
|---|---|---|
| Auto Goal tail | `zaicodeAutoGoalTail.ts` | `auto-goal:tail:<targetKey>:<seq>` |
| Background supervisor (goal continuation) | `zaicodeBackgroundSupervisor.ts` | fresh per attempt |
| Background supervisor (recovery / cutoff) | `zaicodeBackgroundSupervisor.ts` | fresh per attempt |
| Replay recovery | `zaicodeReplayRecovery.ts` | fresh per attempt |
| Scheduler / autostart START | `zaicodeScheduleRun.ts` | fresh per attempt |

`CommandInbox` idempotency is keyed on `commandId`, so it correctly saw five
distinct commands. `sendGoalCommand` enqueued every one of them while the
session was busy: N producers wrote N authoritative rows for one decision. The
duplicate was LOGICAL, and no key-level gate could see it.

## Owner and invariant

The Host stays the single owner of the queue and of goal generations. No new
store, no second SQLite database, no renderer-side scheduler:

> At most ONE admitted-or-pending automatic goal operation exists per
> (session, durable goal generation, logical intent).

"Same string" is not the identity. The operation key is

```
<goalIntentId ?? originalUserIntentId>|<goalGenerationId ?? "no-generation">|<objective>
```

and it is derived at admission from facts the Host already owns:
`input-intent.ts` stamps `goalIntentId` / `originalUserIntentId` from the
producer's declaration and `goalGenerationId` / `goalGenerationStatus` from
`record.app.readTarget()`. A producer can never declare its generation; that
field is host-derived.

## Fail-closed rules

`automaticGoalOperationOf()` returns null — i.e. "admit exactly as before" — for
anything that is not PROVABLY automatic:

- no provenance at all (a pre-T-283 row): not provably automatic and not
  provably human. It is never merged, never deleted, never rewritten;
- `humanAuthored === true` or `origin === "real_user"`: an operator decision;
- an origin/source the classification does not recognize (`unknown`): the
  command keeps its own row and is never used as another operation's identity;
- neither a lineage nor a generation: there is nothing to prove two commands are
  one decision, so text equality is not enough.

## Decision table

`admitBusyGoalCommand()` is the single entry every busy `/goal` producer reaches:

| Situation | Result |
|---|---|
| automatic operation already `queued` / `reserved` / `promoting` with the same key | ACK `noop` + `goal.automaticCoalesced`; no row, no write |
| same objective but a queued row with NO provenance, or provenance the classification cannot prove | ACK `noop` + `goal.automaticCoalesced`; the legacy row stays byte-identical, no twin is added |
| same objective queued by a provably human command for the same generation | ACK `noop` + `goal.automaticCoalesced`; the human's goal is authoritative and will run |
| same objective queued by a human command bound to a SUPERSEDED generation | admitted; that row is different work, and folding a live automatic goal into it would let the goal die with a stale row |
| a different automatic operation (different generation/lineage) | admitted; a new generation is new work, never a duplicate |
| different objective, or a goal item carrying files | admitted; never merged |
| nothing pending | admitted; the queue row is written as before |

The direct (idle) branch asks `alreadyOwnedAutomaticGoalRefusal()`: an automatic
command for the goal that is ALREADY open, on the same generation, with the same
objective is ACKed `noop` + `goal.automaticAlreadyOwned`. Writing it used to
replace the running generation and start a fresh continuation turn — the idle
re-dispatch. The status must be `active`; a terminal generation is the terminal
fence's business (`goal-generation-fence.ts`), which runs first and keeps its
say.

## Race safety

The queue scan is synchronous, the write is not, and two renderer windows can
both pass the scan. `AutomaticGoalAdmissionLedger` mutexes only the admission
window: a bounded lease (30 s) keyed on the `host` object, released when the
queue write fails. It is a claim on a window, NOT a second owner of queue state;
it expires on its own and never outlives the queue item it protects.

It is process-local on purpose. The queue itself is process-local
(`queueItemSchema` — "裁决：CLI 进程死亡即丢"), so an admission claim has exactly
the queue's own durability, and no cross-process table is invented for it.

## Producer contract

An automatic producer that wants coalescing must declare its route:

```ts
inputProvenance: {
  origin: "agent_runtime",
  source: "goal_autocontinuation" | "background_automation",
  goalIntentId: <canonical intent id>,
  originalUserIntentId: <canonical intent id>,
  producerId: "<producer>",
}
```

The tail, the background supervisor and replay recovery already do. A producer
that declares nothing is classified as the operator ingress; that is the
`admittedInputProvenance` contract and it is not weakened here.

## UI contract

A coalesced admission is the outcome the producer asked for, so
`zaicodeContinueHost.sendCommand` treats `noop` with
`goal.automaticCoalesced` / `goal.automaticAlreadyOwned` as success. Reporting it
as a failed send makes the owner retry at the next turn end and produce exactly
the duplicate admission that was just refused.

## Verification

- `apps/zcode-cli/packages/bootstrap/test/zaicodeAutomaticGoalCoalescing.test.ts`
  drives the real handler: 100 identical automatic admissions admit one row and
  one write; 99 reason-coded no-ops; human submissions, different objectives,
  different generations and terminal goals keep their existing behaviour.
- Existing anchors stay green: `zaicodeGoalGenerationTerminalFence`,
  `zaicodeQueueDrain`, `zaicodeT284CommandRouting`, `zaicodeRetryAdmission`,
  `zaicodeT283InputProvenance`.
- `zaicodeT505BackgroundSupervisorDefects` R03 (the T-557 handback wall) is the
  invariant that a blocked goal is not re-dispatched when only the activity
  stamp moved.

## Known residual

The scheduler (`zaicodeAutostart` → `zaicodeScheduleRun` → `startZaicodeInMain`)
dispatches `/goal cc all` with NO declared provenance, so admission classifies
it as the operator ingress and it can neither be coalesced nor fenced as
automatic. Two scheduler dispatches for one project in one window can therefore
still produce two rows. Fixing it is a provenance change with a real product
consequence — a scheduled restart over a `complete` goal would then be refused
by the terminal fence (its only rescue today is that it is misclassified as
human) — so it needs an explicit authorization channel for scheduled restarts
rather than a silent reclassification.

## T49 recovery precondition

Crash, retry, replay and supervisor recovery capture the session index targetID
when planning. The optional recoveryTargetId claim restricts admission only.
The CLI independently binds the durable generation and requires the plan,
admission and current IDs and objective to agree before resuming in place.
Missing or stale recovery, including old unbound requests, cannot create a goal.
Operator pause and compare-and-apply remain authoritative. Explicit manual
creation remains available. A same-text replacement invalidates the plan.
