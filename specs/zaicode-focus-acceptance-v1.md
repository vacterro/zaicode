# ZAICODE focus-independence acceptance — FOCUS-ACCEPT-V1

Status: **new, versioned acceptance contract** (SRC-372 / T-520 P0-E).

## Why this document exists

The acceptance ask referred to "F01–F15". A full search of this repository and of
`.saipen/` found **no canonical definition of F01–F15 here**: the only occurrences
were in the operator handoff corpus and in the earlier acceptance record that
quoted them. The list below was taken from
`SAIHANDOFF_ZAICODE_P0_AUTONOMY_FULL_ENGINEERING_SHIFT_20261110_233244`
("Mandatory focus matrix", F01–F15) and is kept only as the traceability source.

This contract is therefore **not** a recovered F01–F15 definition. It is a new,
versioned restatement written against the same requirement: an admitted,
retrying autonomous run must make progress regardless of whether, where, or
whether at all a renderer window is visible. Any claim of "F01–F15 passed" must
name this document and not the missing historical matrix.

## What must be true in every case

1. **One authoritative owner** of the execution; admitting a second owner never
   happens while the first is live (Host lease, compare-and-admit).
2. **Deadline continuity**: the retry deadline survives focus change, tab
   switch, unmount, reload, renderer crash and Host restart (Host-owned durable
   episode; see `packages/desktop/src/main/hostRetryScheduler.ts`).
3. **No lost work**: a deadline that was accepted keeps producing attempts until
   it settles, is cancelled, or is blocked by a non-retryable failure.
4. **No duplicate dispatch**: one due episode yields at most one dispatch, and
   the Host claim is what decides it, not a renderer timer.
5. **Correct classification**: transient / rate limit / quota / permanent /
   auth each produce their documented behaviour.
6. **Settlement from authoritative evidence**: a run is closed by its executor's
   terminal result, by the Host's owner-loss reconciliation, or by restart
   reconciliation — never by a send acknowledgement alone.

## Cases

| ID | Case | Required evidence |
| --- | --- | --- |
| FA-01 | Transient provider failure retries successfully | attempt 1 fails, attempt 2 dispatches and settles |
| FA-02 | Rate limit honours `Retry-After` | Host `nextAt` ≥ now + Retry-After |
| FA-03 | Provider timeout / recoverable transport failure | classification transient, retry scheduled |
| FA-04 | Alternative provider fallback | route changes, one dispatch, old episode cancelled |
| FA-05 | Permanent unsupported request refusal | status `blocked`, zero further attempts |
| FA-06 | Active window retry | baseline success with the window focused |
| FA-07 | Window blur | deadline unchanged, attempt still fires |
| FA-08 | Renderer hidden / occluded | deadline unchanged, attempt still fires |
| FA-09 | Window minimized | deadline unchanged, attempt still fires |
| FA-10 | Switch to another ZAICODE window | deadline unchanged, no second owner |
| FA-11 | Renderer unmount / reload | durable deadline restored, no attempt lost |
| FA-12 | Renderer crash / reconnect | owner reconciliation, episode reclaimable |
| FA-13 | Host restart | deadlines restored from disk, claim still single |
| FA-14 | Two-renderer contention and execution fencing | exactly one ADMITTED, one REFUSED_ACTIVE |
| FA-15 | Real completion, settlement, no duplicated work | terminal settlement, duplicate count 0 |

## Test lanes (do not mix them)

- **Lane A — deterministic headless.** No Electron, no timers of the app under
  test: the Host scheduler, lease store and policy functions with a fake clock
  and injected I/O faults. This is where RED/GREEN controls live.
- **Lane B — packaged Host execution.** The packaged application with a
  throwaway profile, driven through the real preload bridge
  (`scripts/verify-zaicode-host-lease-race.cjs`).
- **Lane C — genuine background throttling / focus.** A packaged run **without**
  `--disable-backgrounding-occluded-windows`,
  `--disable-renderer-backgrounding` and `--disable-background-timer-throttling`,
  on an **independently isolated desktop session** with explicit authority, on
  which real OS focus and occlusion happen. The quiet harness flags used by the
  UI gates make the app responsive but prove nothing about background timing, so
  a Lane C result may never be claimed from a quiet run.

## Local provider fixture

`packages/desktop/scripts/fixtures/local-failure-provider.cjs` serves scripted
provider responses (transient 500, 429 + `Retry-After`, hang, permanent 400,
success) on a loopback port. It is the transport-boundary fixture for Lane A/B:
failures are produced by a real HTTP response, not by fabricating renderer error
state, and no paid vendor credential is involved. `--selftest` asserts the whole
scripted sequence without the application.

## Current status (honest)

- Lane A: covered by `packages/desktop/test/hostRetryScheduler.test.ts`,
  `hostExecutionLeaseStore.test.ts`, `desktopWindowButtonPosition.test.ts` and
  `packages/ui/test/zaicodeHostAdmissionCapability.test.ts`.
- Lane B: FA-14 proven on the packaged build; see the acceptance receipt.
- Lane C: **not executed**. No isolated authorized desktop session was provided,
  and the operator's desktop must not be captured. FA-06…FA-09, FA-12, FA-15 are
  therefore open.
- FA-01…FA-05 are open until a real failing episode is produced through the
  fixture with the application's recovery path, and FA-15 needs the missing
  Host-visible terminal execution signal.
