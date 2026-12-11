# T-511: SQLite maintenance safety

## Owner and operation order

`SqliteSessionStore` owns persisted maintenance coordination. `StorageCoordinator`
requests cleanup/compaction through that adapter. Renderer responses are projections,
not completion authority. Additive migration `0025_storage_maintenance_indexes`
adds only bounded-scan indexes; no historical migration or new dependency changes.

The adapter repository separates retention policy/statistics, eligibility, and
durable process coordination from cleanup/compaction orchestration. The existing
`storage-retention` entrypoint remains compatible; the split introduces no second
owner or altered transaction order.

Protocol integration keeps storage route validation and coordinator startup in
`storage-protocol`; request session-ID collection stays with session residency.
The server still acquires durable protection before awaiting residency and releases
it after residency, except for explicit deletion which must not protect itself.
The gateway host contract and shared command-result schemas may live in separate
modules, with their existing public exports retained. These boundaries remove
integration file-size violations without raising frozen lint budgets or changing
admission, deletion, acknowledgement, or shutdown ordering.

```text
maintenance request
    |
    v
SQLite compare-and-acquire (owner + fencing token)
    |
    v
validate persisted protection and cross-process activity
    |
    v
renew + revalidate inside each DELETE write transaction
    |
    v
measured checkpoint/compaction result
    |
    v
fenced release, typed acknowledgement
```

## Protection

- Each session's canonical pin is a same-database `session_entry` of type
  `storage/pin`, ID `storage_pin:<sessionId>`, with a strict boolean and monotonic
  revision. Missing legacy facts remain protected skips that advance pagination;
  corrupt, duplicate, foreign-owner or unreadable facts fail closed.
- Pin reads and compare-and-set mutations validate the target's persisted workspace
  and existence in the same transaction. Commit precedes acknowledgement and index
  projection. Pin changes do not touch session age. Stale revisions cannot overwrite
  newer pin/unpin decisions; failed projection cannot undo committed protection.
- Only explicit unpin or trusted internal ID mint plus a new row can establish
  `pinned:false`. Preserved-ID imports/restores and UPSERT are not mint evidence.
  Legacy positive pins may initialize absent facts but never replace canonical
  false. One Host's index cannot establish complete cross-Host legacy inventory.
- Legacy `storage.pinned_sessions` remains additive protection. An existing value
  must be a JSON array containing only nonempty IDs; read/parse/type failure blocks
  cleanup with `pinned_sessions_unknown`. Absence proves no canonical negative.
  Explicit force-delete stays separate.
- Cleanup must not substitute caller-provided pins for persisted pins. Re-read
  protection under the DELETE write lock so concurrent pin changes cannot lose
  protection. Unknown safety predicates preserve data.
- An existing retention config must be structurally valid. Unknown/corrupt config
  disables cleanup including a manual retention scan; `Never` (0) remains Never.
  Partial configuration updates read, merge, validate, and write under one
  `BEGIN IMMEDIATE` transaction so an unrelated concurrent update cannot restore
  stale retention or opt-out settings.
- Each running CLI publishes its resident session IDs under a unique process
  lifetime ID before serving/maintaining. Expiry alone never proves a live OS
  process inactive. Read/parse/liveness uncertainty blocks automatic deletion
  and VACUUM; a proven dead process can be recovered. Maintenance and activity
  admission share SQLite's write-lock order.

## Coordination

- Cleanup and VACUUM use the same persisted exclusive lease at the adapter entry.
  Owner ID alone is insufficient; each acquisition receives a fresh token.
- Only the same unexpired owner/token/PID may renew or perform maintenance.
  A matching owner/token/PID may release its own expired lease. Each DELETE
  validates and renews ownership inside `BEGIN IMMEDIATE`; a stale owner cannot
  commit an effect or release its successor's lease.
- App close and durable protection release settle separately. A failed release
  keeps the resource protected; retry must not repeat an already successful
  underlying app close.
- A failed terminal maintenance release reports failure while preserving committed
  deletion counts. Retain its exact fence for retry before later maintenance,
  activity admission, or connection close; never recover a still-running owner
  merely because its TTL expired.
- Long synchronous VACUUM relies on SQLite's exclusive writer lock in addition
  to the lease; cleanup cannot write while VACUUM is executing. An expired lease
  with a live/unknown process owner remains blocking. Proven crash recovers it.
- Corrupt lease state is a diagnostic failure, never implicit absence.
- Test effects run only on disposable databases. Existing user data is never a
  test fixture. No foreground/window/input control is used.

## Results and boundedness

- `completed` acknowledges a successful logical cleanup pass, not file shrinkage.
  Physical reclamation is measured from DB/WAL/SHM file sizes; unknown measurement
  must not become zero-byte evidence. Compaction can be completed, deferred,
  failed, or not needed, with its own reason.
- A returned WAL checkpoint `busy` is distinct from failure/success. Busy/failure
  defers VACUUM; no catch-only fallback can establish a successful checkpoint.
- Cursor persistence failure is observable. Persist progress with deletion or
  fail before the next effect; never silently rewalk a protected prefix forever.
- Candidate work and statistics queries are bounded. Incomplete eligibility
  measurement has an explicit unknown flag rather than an exact zero claim.

## Acceptance controls

1. RED then GREEN: aged pinned session with corrupted pin JSON preserves session,
   messages, parts, todos and input history after repair; absent/empty/valid pins
   still operate normally. Read failures and malformed values fail closed.
2. Two independent OS processes share a disposable SQLite DB: cleanup/cleanup,
   cleanup/VACUUM, long lease, crash, stale release and foreign active session.
3. Measure mass deletion DB/WAL/SHM, freelist, rows and restart integrity; simulate
   a WAL reader and checkpoint busy without touching user databases.
4. At least 10,000 mixed sessions, protected prefix, restart across bounded passes,
   corrupted/persistence-failed cursor, ordering mutation, manual/scheduled scan.
5. Existing Never, eligibility, coordinator and pagination regressions stay green.
   Typecheck, lint, architecture, available full suites and packaged parity are
   separate evidence. Missing installed acceptance cannot be marked DONE.
