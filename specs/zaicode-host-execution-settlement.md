# Wave 3: Host execution settlement (SRC-373 / T-521)

The desktop main process holds two independent authorities that must agree on
exactly one fact per execution attempt: the durable Host execution lease
(`hostExecutionLeaseStore.ts`, keyed by `projectKey` + `sessionId` +
`commandId`, fenced by `leaseId`) and the execution lifecycle recorder
(`hostExecutionLifecycle.ts`, keyed by `executionId`, fenced by
`ownerId` + `fencingToken` + `seq` + `sessionGeneration`). Before this change
they were joined only by `sessionId`, so a terminal event settled whichever
same-session lease was newest, across projects, regardless of which attempt
actually ran, and regardless of whether the run succeeded or failed.

## Owner

- `hostExecutionLifecycle.ts` owns the per-attempt state machine and the
  transition rules. It never touches the lease store directly.
- `hostExecutionLeaseStore.ts` owns the durable lease and the admission,
  settlement and generation-reconciliation decisions.
- `hostExecutionLifecycleHost.ts` is the only bridge between them. It settles
  an execution only through the exact-match entry point below.
- `taskRealtimeBus.ts` owns the real execution facts: the executor utility
  process acquires a run lease, publishes a terminal stream batch, and releases
  the run lease. It feeds the recorder; it never settles.

## Binding

An attempt is identified by the execution (run) id. The lease may only be
settled for an attempt whose identity was bound to it:
`markExecuting(leaseId, { executionId, fencingToken, ownerId })` records the
execution identity on the lease, durably, inside the same critical section as
the `executing` transition. Settlement reads that binding and refuses anything
it cannot prove:

- `settleExecution({ sessionId, executionId, ownerId, fencingToken })`
  matches the lease by bound `executionId`, then requires the
  `fencingToken`, the bound owner and (when supplied) `leaseId` / `projectKey`
  to agree. `NO_MATCHING_EXECUTION` settles nothing: a terminal event for an
  execution that was never bound is a Host bug, not authority.
- A bound lease that is no longer live never settles the episode. If a newer
  live lease exists for the same `projectKey` + `sessionId`, the answer is
  `REFUSED_STALE_OWNER` and that newer lease keeps running; otherwise the
  episode is already closed (`ALREADY_SETTLED`).
- A duplicate terminal for one `executionId` answers `ALREADY_SETTLED`; the
  recorder refuses the second transition (`ILLEGAL_TRANSITION`) and emits one
  terminal callback. Settlement is idempotent by construction.

## Event sequence

1. The executor host acquires a run lease; the recorder observes `running`.
2. The executor publishes a terminal stream batch. The recorder observes
   `settling` and records the outcome the terminal event actually reported
   (`pendingOutcome`), so a `task_error` terminal stays a failure.
3. The executor releases the run lease. The recorder observes `terminal` with
   that outcome. A release with no terminal batch is a failure
   (`run_lease_released_without_terminal_batch`).
4. `onTerminal` settles the bound lease exactly, then settles the retry
   episodes of the settled lease's own `projectKey` + `sessionId`. Without a
   proven lease scope, no retry episode is touched.
5. Executor loss (`markHostLost`) makes the attempt
   `unknown_requires_reconcile` and settles nothing; only
   `reconcile()` — an explicit Host decision — closes it.
6. A restarted Host reconciles the previous generation's live leases
   (`reconciled`); the new generation's attempts bind and settle their own.

## Outcome and restart

Success and failure travel as facts: `pendingOutcome` is captured at the
terminal stream batch and carried into the terminal transition, so the lease
settles for the outcome the executor reported, never for the lease-release
order. Oversized mirror batches take the same path as ordinary ones, because a
large payload must not remove the lifecycle evidence.

## Tests

`packages/desktop/test/hostExecutionSettlement.test.ts` covers: cross-project
same-session settlement, a stale attempt that cannot settle a newer lease, a
failure outcome that stays a failure, duplicate terminal settlement, restart
reconciliation of a bound executing lease, and an unbound execution that
settles nothing.
