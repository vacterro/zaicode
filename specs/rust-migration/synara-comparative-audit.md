# Synara comparative architecture audit (SRC-561 / T-747)

Reference pinned at Synara commit `bd36bdd5d0c3d212c1601f6b0bb02c38bd680219`
("Release Synara 1.7.5 Stable", 2026-12-03). License: MIT,
`Copyright (c) 2026 T3 Tools Inc.` and `Copyright (c) 2026 Emanuele Di Pietro`.
Read-only study; nothing is copied into ZAICODE and no visual design is reused.

Reviewed: `.docs/architecture.md`, `.docs/provider-architecture.md`,
`.docs/transport.md`, all orchestration/persistence/provider Layers named in the
mission, `docs/external-mcp.md`, and the five benchmarks (real paths:
`apps/server/src/orchestration/Layers/ThreadHistory.benchmark.test.ts`,
`.../StreamingPersistence.benchmark.test.ts`,
`apps/server/scripts/{orchestration-thread-replay,provider-runtime-journal,acp-wire}-benchmark.ts`).

Classification legend: ALREADY IMPLEMENTED (AI); IMPLEMENTED BUT INCOMPLETE
(IBI); MISSING (M); NOT APPLICABLE (NA); REQUIRES FURTHER VERIFICATION (RFV).

## 1. Session and runtime separation (§2, P0)

| Guarantee | ZAICODE state | ZAICODE reference | Synara pattern | Class |
|---|---|---|---|---|
| Stable conversation identity | session id is the durable identity across reopen/restart | `session` table `id`; `packages/bootstrap/src/zcode-protocol/v4-session-lifecycle.ts:196-247`; recovery preserves the id (`session-recovery.ts:61-260`, T-744 trash) | thread id owned by orchestration; runtime is a separate record | AI |
| Runtime-independent history | messages/parts live in SQLite, replayed without the original runtime | `adapters/src/storage/session-store/`; `zcode-protocol-v4/cold-event-merge.ts:57-133` | `orchestration_events` + projected snapshots | AI |
| Read-only historical access | surviving-metadata panel when the runtime is gone | T-735/T-744 packaged panels; `session-recovery.ts` | snapshot read independent of provider runtime | IBI (history shown read-only, but live rendering still needs runtime activation for full turns) |
| Separate provider-native identity | no column/record for a provider thread or resume cursor; resume replays the local transcript | `session` schema (`~/.zcode/cli/db/db.sqlite`: id, project_id, workspace_id, slug, directory, path, title, version, …); no provider session id | `ProviderSessionRuntime` (threadId, providerName, adapterKey, runtimeMode, status, lifecycleGeneration, lastSeenAt, resumeCursor, runtimePayload) at `persistence/Layers/ProviderSessionRuntime.ts:35-126`, migration `004:8-26`, `059`, `119` | M |
| Runtime generation fencing | owner/pid presence only; no monotonic lifecycle generation | `session_runtime_presence`; `readActiveSessionIdsAcrossProcesses` | `lifecycleGeneration` fences stale provider callbacks (`ProviderRuntimeIngestion.ts:3003-3032,3348-3396`) | IBI |
| Durable resume metadata | session entries + admitted inputs are durable; recovery reads rows, trash, alternate roots | `session_entry`, `session_input`; `session-recovery.ts:61-260` | runtime record plus journal cursors | IBI |
| Verified recovery after Host restart | packaged restore proven, including retention-deleted sessions (T-744) | `.saipen/evidence/T-744/README.md`, receipt `t744-session-recovery-receipt.json` | journal replay plus snapshot fallback | AI |
| No replacement conversation | recovery restores the exact session id; missing data reports truthfully | same | thread identity never re-created for a runtime loss | AI |
| `fault.subscribe.sessionNotFound` | root cause was 30-minute retention hard delete; snapshot-before-delete now prevents it; live app restart pending | T-744 evidence; `storage-retention.ts` + `session-trash.ts` | provider runtime absence does not imply thread absence | IBI (code fixed, operator restart pending) |

Smallest justified change: add a provider-session record keyed by the stable
session id (provider name, adapter key, runtime generation, resume cursor) and
use its generation to fence late provider callbacks. Do not add a second history
store; the existing `session`/`message`/`part` rows stay the transcript truth.

## 2. Durable orchestration (§3, P0)

| Concern | ZAICODE | Ref | Synara | Class |
|---|---|---|---|---|
| Command intent dedupe | `(sessionId, commandId)` in-flight map + settled ACK memory; survives renderer retries, not Host restart | `command-inbox.ts:121-197` | durable `command_receipts` with fingerprint/result sequence | IBI |
| Command receipts | no receipt row; ACK is returned live | `commands/executor.ts:32-40`; command-result types | `Migrations/002_...:8-30`; `OrchestrationEngine.ts:336-425,1257-1414` | M |
| Event sequence | monotonic per-session sequence + `logEpoch` | `transport.ts:89`; `session_entry` sequence; `ProductProjection` revision (`product-projection.ts:413-503`) | `orchestration_events.sequence` + `stream_version` unique | AI |
| Causation / correlation | no dedicated columns; trace context rides payload | `session_entry` columns (id, session_id, type, data); `traceContext` in payloads | `command_id`, `causation_event_id`, `correlation_id` columns + indexes | M |
| Projection pipeline | `ProductProjection` snapshot + revision; cold rebuild from events, no durable projector cursor | `product-projection.ts:413-503`; `cold-event-merge.ts:57-133` | `projection_state(projector,last_applied_sequence)`, monotonic cursors, lag repair (`ProjectionPipeline.ts:2160-2626`) | IBI |
| Snapshot serving | conversation snapshot with revision + view caps | `product-projection.ts:499-536` | `ProjectionSnapshotQuery` with min required cursor and incomplete-state refusal (`:586-590,1155-1185`) | IBI |
| Provider side-effect delivery | queue/guide reservations and command dedupe; no durable consumer ledger with `dead/uncertain` quarantine | `core/runtime/methods/steering.ts`, `pendingInputReservations`; `queue-delivery.ts` | delivery ledger claim/retry/uncertain (`Migrations/064`; `ProviderCommandReactor.ts:9548-10520`) | IBI |
| Director ON/OFF durability | durable JSON campaign store with atomic rename/flush; packaged restart proof (T-746) | `services/src/zaicode/zaicodeAuditAutopilotStore.ts:392,632-717`; receipt `h33-director-policy-receipt.json` | command receipts + project policy rows | AI for policy; IBI for cross-process command receipts |
| Renderer not authoritative | Host owns queues/goals; renderer holds only projections | `SessionPane` dispatch/ACK paths; T-743/T-744 | orchestration owns state | AI |

Smallest justified change: add a durable command receipt table keyed by
`(session_id, command_id)` with accepted result revision/sequence, plus
`correlation_id`/`causation_event_id` on the existing session event rows. That
closes restart/retry duplication without a second event log.

## 3. Snapshot and replay (§4, P0)

- ZAICODE already subscribes with `{logEpoch, seq}` (`transport.ts:89`),
  conversations and the sessions-index have separate subscriptions
  (`v4-gateway.ts:977-1001`), and cold resume merges durable events with live
  ones (`cold-event-merge.ts:57-133`).
- Missing relative to Synara: a per-boot `serverInstanceId` negotiation and an
  explicit 426-style "resubscribe with a fresh snapshot" protocol
  (`.docs/transport.md:9-35`; `wsCompatibility.ts:19,118-162`), and bounded
  replay thresholds with `ORCHESTRATION_RESNAPSHOT_REQUIRED`/snapshot-stalled
  escalation (`wsSnapshotLiveStream.ts:330-410`).
- Classification: epoch/seq cursor AI; snapshot fallback IBI; generation
  negotiation M; stale-fencing IBI. Smallest change: include a boot generation
  in the subscribe result and refuse a cursor from a previous generation with an
  explicit resnapshot reason; keep the current projection revision CAS.

## 4. Same-thread provider handoff (§5, P0)

MISSING. ZAICODE has no provider handoff concept: sessions are local transcripts
and the provider is bound per request; Director SAIHANDOFF is a corrective
message, not a provider switch. Synara's `handoff.ts:4-15,115-292` is transcript
replay metadata plus imported messages (`thread.handoff.create`,
`Migrations/017`, `packages/contracts/src/orchestration.ts:1593-1615`), not
native state transfer. Recommendation: do not implement provider handoff now;
if it is ever added, reuse this shape (visible transcript + bounded mission
context + explicit attribution), keep it distinct from Director corrective
handoff, and never claim hidden provider reasoning transfers.

## 5. Provider adapter contract (§6, P1)

IBI. ZAICODE's model/provider layer normalizes requests (`adapters/src/model/*`,
`packages/provider`, `model-option-map`) and supports non-preemptive guide,
interrupt and failover, but capability differences are expressed through
scattered conditionals rather than one declared capability record. Synara's
`ProviderAdapter.ts:85-109,166-404` (capabilities + canonical event stream +
`runtimeEventDelivery`) and ACP runtime (`AcpSessionRuntime.ts:253-272`) are the
reference shape. Smallest change: a typed capability record per provider
(steering, interrupt, resume, compaction, tools, approvals, native review, model
switch, streaming) consumed by the existing queue/guide/interrupt paths; no ACP
adoption is required now.

## 6. Safe review, worktrees, checkpoints (§7, P1)

IBI. ZAICODE has a real Git checkpoint service (hidden refs; create/diff/
restore/delete) in `packages/services/src/git/repo/gitCheckpointRepo.ts:28-46,255-400`,
exposed via `gitCheckpointService.ts`. It is not integrated with turns or
provider dispatch, and there are no managed worktrees. Synara captures a
pre-turn checkpoint before provider dispatch, stamps the runtime sequence into
the same transaction (`OrchestrationEngine.ts:1320-1348`;
`ProviderCommandReactor.ts:4565-4610`) and restores with a rescue ref
(`:2590-2670`). Smallest change: capture a checkpoint before risky Reviewer
writes and require diff+tests before restore; keep ordinary agent work in the
operator's tree. Reviewer per-project policies already exist (T-742).

## 7. Performance benchmarks (§8, P1)

MISSING at history scale. ZAICODE has the T-717 scenario matrix (B01-B20,
achieved 2,791-test UI family, packaged restart/latency evidence) but no
1,000/5,000/20,000-event persistence/replay benchmark and no ACP-wire
benchmark. Synara's five benchmarks are opt-in and measure real services
(history read/append at 1k/5k/20k, 200 KB streamed in 40-byte deltas, full and
scoped replay at 8,000 events, 2,000 journal events, ACP throughput/latency).
Recommendation: port the *measurement shapes* into ZAICODE harnesses using the
existing T-717 profile/receipt machinery as the Rust-migration gate; do not
claim Synara superiority without paired ZAICODE numbers.

## 8. External MCP gateway (§9, P1)

MISSING. ZAICODE consumes MCP servers as a client
(`adapters/src/mcp/*`, settings schema) but has no authenticated external
control gateway. Synara's model is substantial: loopback-only endpoint,
domain-separated SHA-256 credential hash (`ExternalMcpService.ts:34-39`),
audience check, expiry/revocation, project allowlist, capability gates,
`requestId` idempotency, rate/concurrency limits and prompt-free audit rows
(`docs/external-mcp.md:118-174`, `Migrations/074-080`). This is a product
feature, not required for reliability; keep it out of the P0 batch.

## 9. Rust migration relevance (§10) and prioritized changes

Patterns worth carrying into the future Rust Host: durable typed
commands/receipts, per-stream event sequences with causation/correlation,
projection cursors and snapshot-incomplete refusal, provider-session runtime
records with lifecycle generations, bounded callback ingress
(`boundedCallbackIngress.ts:38-299`), and pre-dispatch checkpoints. Do not port
TypeScript class structure or the Synara UI.

Smallest justified integration changes, ordered:

1. P0: provider-session runtime record + lifecycle generation fence (addresses
   the remaining sessionNotFound/runtime-absence class).
2. P0: durable command receipts + correlation/causation on session events
   (Director/queue/handoff survive restart without duplicate side effects).
3. P1: boot-generation negotiation with explicit resnapshot reason.
4. P1: checkpoint-before-risky-Reviewer-write integration.
5. P1: history-scale benchmarks (1k/5k/20k) as migration gates.
6. Later: external MCP gateway, managed worktrees, ACP/provider capabilities.

No duplicate umbrella ticket is created; this report is the deliverable and the
integration items above remain candidates for the existing Rust migration
program (T-745) and the P0 reliability batch (T-744/T-746).
