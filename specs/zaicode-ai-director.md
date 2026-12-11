# AI Director — architectural spec (R001, T-596 / SRC-439)

Status: SPEC (authoritative design contract; code follows this document)
Scope: one independent AI Director role for ZAICODE, supervising selected projects.

## 1. Purpose and boundary

The AI Director is an independent quality-audit and remediation-supervision
role. It replaces the human's constant audit loop with an in-app supervisor
that watches goals, verifies DONE claims against evidence, audits work, and
hands actionable findings back to the original executor.

Fundamental boundary (SRC-439 §3): **AI review is evidence and recommendation,
not authorization.** A Director verdict can never:

- modify source code itself;
- fabricate or forge operator ingress;
- bypass an explicit Stop or a SAIPEN hard-wait;
- open a new privileged SAIPEN work item;
- grant itself authority it did not receive from the host.

The deterministic host orchestrator owns admission, leases, scheduling,
delivery, retry, concurrency, persistence, and safety gates. SAIPEN owns the
authoritative board, tickets, receipts, and conformance. The selected model
only produces structured verdicts and findings.

## 2. Reuse map — no competing engines, no renderer timers

This design **extends** existing surfaces and adds none of the following: a
second autopilot engine, a second audit loop, a second scheduler, a renderer
timer, or a new state owner for an existing concept.

| Concern | Existing owner (reuse) | Director change |
|---|---|---|
| Durable campaign + steps | `ZaicodeAuditAutopilotCampaign` / `Store` (`packages/services/src/zaicode/zaicodeAuditAutopilot*.ts`) | Additive `director` fields to the campaign schema (v2 additive) |
| Orchestration control plane | `IZaicodeAuditAutopilotService` (`start`/`load`/`list`/`pause`/`resume`/`stop`/`step`) | Add `directorStart`, `directorPause`, `directorResume`, `directorStop`, `directorStatus` |
| Model selection + generation | `ZaicodeAuditService.generate` / `resolveAuditAgentForModel` / `buildZaicodeQuick3WavePrompt` | Bind the chosen Director model through this path; no new model client |
| Admission + heartbeat | `zaicodeAuditLoopAdmission.ts`, `zaicodeAuditAutopilotHeartbeat.ts` | Director uses the same admission gate; no new idle tick |

### Source observation and decision admission

The audit service owns source observations. Heartbeats and diagnostics may use
bounded cached identities. Review admission and settlement, corrective delivery,
objective convergence, and post-inference supervisory validation require fresh
source evidence. The supervisor passes its cancellation and deadline through
to the observation and discards a decision whose source changed during inference.

```mermaid
sequenceDiagram
  participant D as Director
  participant C as Source observation cache
  D->>C: Observe source for scheduling
  D->>D: Run inference against observed source
  D->>C: Verify current source before admitting decision
  C-->>D: Fresh result or invalidation
  D->>D: Admit only on matching authoritative source
```

An invalidation fences active and waiting observations through delivery.
Physical collection remains owned until it ends, even when its caller stops
waiting. Fresh callers can share a collection if all are waiting when it starts.
A new fresh caller arriving during the scan waits for a new scan. Limit probes
may extend reuse but preserve the original content observation timestamp.

| Purpose | Current producer | Evidence |
| --- | --- | --- |
| Scheduler observation | Director heartbeat and pre-consultation source read | Bounded reuse |
| Diagnostic observation | Source scan status and limitation probes | Bounded reuse, with scan and probe timestamps |
| Corrective delivery | Autopilot executor handback, dispatch, and audit fix preparation | Fresh |
| Review admission and settlement | Direct Review admission, generation, queued dispatch, settlement | Fresh |
| Objective convergence | Host goal verifier, one-shot conclusion, Direct Review conclusion | Fresh |
| Supervisory revalidation | Director supervisor after inference | Fresh with cancellation |

Source scanning tracks actual enumerated file entries, stat calls and hashed or
reused bytes for each physical collection. Expanding collapsed Git directories
queues their names for the repository's digest pass.
| Navigation / workspace | `ZaicodeSidebarNavBlock`, `Workspace` | Add one compact nav entry + one panel; reuse existing workspace/project list |

The caller owns the clock. The host drives the Director through the existing
step/heartbeat pathway, so there is no `setInterval` in the renderer and no
idle-tick AI waste.

## 3. Contracts (@zcode/shared, additive)

All types are additive and backward-compatible. Existing consumers compile
unchanged.

- `ZaicodeDirectorConfig` — global ON/OFF, selected model id, mode, per-project
  overrides, acceptance criteria, custom/default prompt selector, triggers,
  budgets (audit depth, concurrency, max iterations, cost ceiling).
- `ZaicodeDirectorModelPolicy` — model id, per-project override, optional
  reasoning effort, fallback policy (`fail_closed` default), verified
  provider/model receipt.
- `ZaicodeDirectorPolicy` — versioned default policy document plus immutable
  safety/evidence contract and fingerprinted composer output.
- `ZaicodeCompletionStage` — ordered taxonomy:
  `TURN_COMPLETED`, `TASK_COMPLETED`, `TICKET_COMPLETED`,
  `GOAL_CLAIMED_COMPLETE`, `GOAL_VERIFIED_COMPLETE`, `AUDIT_ACCEPTED`,
  `PROJECT_ACCEPTED`. Stages are distinct; none implies the next.
- `ZaicodeDirectorBudget` — audit depth, concurrency, iteration/cost limits,
  and honest `cost-unknown` reporting.
- `ZaicodeDirectorEvent` — durable, append-only, machine-origin record with
  source identity, policy fingerprint, model identity, project key, and stage.
- `ZaicodeMorningReport` — deterministic summary of verified checks, fixes,
  blocked items, and open findings for the night shift.

## 4. Model binding (R003)

- The operator selects a connected model from the existing model registry.
  Metrics-only models are excluded from the picker.
- Selecting the same model used by executors raises a non-blocking warning.
- Per-project overrides use the same model id space.
- Before each audit dispatch the host resolves the model via
  `resolveAuditAgentForModel`; if unavailable and fallback is disallowed,
  the audit **fails closed** with a durable event. No silent substitution.
- The verified provider/model and any fallback are recorded in the event and
  the Morning Report.

## 5. Prompt policy (R004)

The composed prompt is, in order:

1. Immutable Director Safety & Evidence Contract (never replaceable).
2. User Director Instructions (or the versioned Default Director Policy when
   the field is empty).
3. Project Acceptance Criteria.
4. Current Verified State.
5. Evidence Package.

User rules may change rigor, criteria, and workflow but never host authority,
safety, budget, or an explicit Stop. The composed prompt is versioned and
fingerprinted per audit run. A mid-run edit applies only to the next safe
cycle; the in-flight cycle keeps its original fingerprint.

## 6. Completion detection (R005)

The Director evaluates stages, not message counts. Inputs: original user goal,
project requirements, SAIPEN BOARD/STATE, linked tickets, Git HEAD/changes,
test/build results, agent handback, blockers, receipts, publication state,
and packaged acceptance state.

A DONE claim is rejected unless backed by actual code delta and objective test
results in the applicable runtime. "All tickets done" means all in-scope
permitted work for the selected goal, not forced closure of foreign historical
blockers.

Remediation is handed to the **original executor**, preserving executor
identity and machine-origin provenance, with no duplicate tickets. The
Director never interrupts an active executor turn.

## 7. Audit, verdicts, and stop conditions (R006)

Audit dimensions: requirement completeness, behavior, security, performance,
UX, integration, regressions, model/provider metadata, test honesty, evidence
freshness, source/build/runtime parity, false DONE, and open tickets.

Structured verdict (extend existing structured review results minimally):

- `verdict`, `project`, `scope`, `source_head`, `model_identity`,
  `policy_fingerprint`;
- `requirements_checked`, `verified_passes`;
- `findings[]` with `id`, `severity`, `title`, `evidence`, `affected_files`,
  `reproduction`, `expected_behavior`, `acceptance_tests`,
  `recommended_owner`;
- `unverified_claims`, `blocked_requirements`, `recommended_next_action`.

Reuse existing A3/AuditLoop states where available; add only genuinely new
ones. `CLEAN_VERIFIED` requires two distinct clean passes against the same
source identity. Repeated identical findings trigger `NO_PROGRESS`. Source
drift invalidates a pass. Per-project isolation, cross-window single owner,
pause/stop/OFF, restart recovery, and SAIPEN hard-wait/grant respect are
enforced by the host.

## 8. UI (R007)

- Compact `AI DIRECTOR` entry in the Sidebar, adjacent to existing automation
  controls.
- One unified panel: Global ON/OFF; connected model picker (metrics-only
  excluded, same-model warning, fallback); mode; multi-project selection with
  per-project overrides and criteria; acceptance policy; custom/default
  prompt viewer; triggers; budgets; Start/Pause/Resume/Stop.
- Live Dashboard with authoritative state, counters, event timeline, and
  Morning Report.
- UI renders host-authoritative state only; it never computes verdicts.

## 9. Localization and docs (R008)

Ship RU/EN/ET/JA strings and full 33-locale catalog parity, plus a Help wiki
article and a Shift-handoff note describing night-shift operation.

## 10. Validation (R009, R010)

- Unit/integration coverage for T1–T24 across shared, services, ui, and
  desktop packages.
- Packaged Windows E2E (`verify-t596-ai-director.cjs`) on a staged unpacked
  build covering T24 (night-shift restart recovery).
- Red controls for each gate so a green result can fail.

## 10.1 T-597 implementation boundary

The defect class this revision eliminates is **false Director activity**: the
panel can claim that a project is watched or a campaign is running without an
A3 dispatch, while the selected model and custom instructions never reach the
audit worker.

- A3 Audit Autopilot remains the sole campaign owner and executor. The Director
  stores its frozen run configuration on that durable campaign and sends each
  iteration through the existing Quick3 audit service. It adds no scheduler,
  model client, renderer clock, or repair capability.
- Project choices come from ZAICODE's canonical known-workspace registry and
  use its stable workspace key and real path. Account-list positions are not
  project identities.
- The selected model and allowed fallback become the existing Quick3 model
  policy. Every wave resolves through the existing audit-agent resolver. An
  unavailable selected model with fallback disabled blocks the audit; it must
  not silently use the executor's default model.
- The existing Director prompt composer produces the immutable safety
  contract, selected default/custom instructions, project criteria, verified
  A3 state, and evidence. The composed text and fingerprint are frozen onto
  each audit campaign and included in its existing Quick3 prompt. Mid-run edits
  affect later iterations only.
- Start, Pause, Resume, Stop, and OFF call or reflect the durable A3 service.
  Displayed project, model, status, iteration, finding, and report data come
  from the known-project registry and durable A3/autopilot campaigns; no local
  React state may stand in for a successful host action.
- The dashboard and morning report are deterministic projections of those
  persisted campaigns and audit artifacts. Unknown cost stays unknown, and
  model output alone never proves completion or authorizes remediation.

The boundary is deliberately incremental: this section makes no claim that the
existing static `verify-t596-ai-director.cjs` script is packaged Windows E2E.
R009/R010 still require objective behavioral and packaged-runtime evidence.

## 10.2 T-612/T-611 canonical executor session and delivery lifecycle

A Director finding may be delivered only to the executor session that
authoritatively owns the audited Work. No random or most-recent conversation,
array position, project-name match, unchecked path, or session from another
workspace may be used as a target.

The Host-owned resolver returns one typed result. `RESOLVED` carries the
workspace identity, session id, executor identity, goal generation, related
Work id and resolution source, and only after the record is checked against the
current source/goal generation and permitted workspace. Other outcomes are
`CREATE_ELIGIBLE`, `NOT_FOUND`, `AMBIGUOUS`, `INACTIVE`, `WRONG_WORKSPACE` and
`AUTHORITY_BLOCKED`, each with a diagnostic reason. Explicit user target, then
the Work/executor's session, then a trusted project/Work association are the
only admissible resolution sources. Side sessions and forked/child sessions are
never eligible. When no session exists, `CREATE_ELIGIBLE` permits the Host's
normal create-session API only together with a goal and an allowed scope.

Delivery state is owned by the durable Director event journal, not by the
existence of a delivery key. `PREPARED`, `ADMISSION_PENDING`, `ADMITTED`,
`DUPLICATE_RECONCILED`, `REJECTED_RETRYABLE`, `REJECTED_TERMINAL`,
`MODEL_INPUT_COMMITTED` and `EXECUTOR_REPLIED` are distinct. A key alone never
proves delivery: a retryable Host rejection remains retryable, an uncertain ACK
is reconciled against the same logical command identity before any new send,
and a committed admission keeps its deterministic command id across restarts.
Queue admission, model input commit and executor reply each need their own
authoritative event identity; none implies the next stage.

A3 calls the resolver and delivery only after the SAIPEN repair grant and
findings are confirmed. Zero findings, stale audits, withdrawn authority, an
explicit Stop, a foreign session, and duplicate completion events never send.
SAIPEN remains the sole remediation owner; visible Director handback never
starts a second implementer.

## 10.3 T-619 complete Live Console, real streams, Director chat, reconnect, and continuous orchestration

This revision completes the operator-facing AI Director Live Console and
continuous `UNTIL_CLEAN` orchestration without adding a second execution owner,
Host, scheduler, or event database:

1. **Truthful counters and execution states (D1–D3):**
   - `historicalIterations` counts completed/closed iterations separately from
     `openIterations` (currently open iterations on non-terminal campaigns).
   - `activeWorkerJobs` requires an active non-terminal job status, non-terminal
     parent state, and fresh heartbeat/activity; terminal job IDs never count.
   - `AUDIT_JOB_RUNNING`, `MODEL_REQUEST_RUNNING`, `TOOL_RUNNING`,
     `WAITING_PROVIDER`, `WAITING_TOOL`, `WAITING_EXECUTOR`, and `AUDIT_QUEUED`
     are distinct. A fresh audit job without provider-level inference evidence
     is labeled `AUDIT_JOB_RUNNING`, never `MODEL_REQUEST_RUNNING`.
2. **Expiring liveness without a second poller (D4):**
   - A lightweight UI-only freshness clock recomputes liveness from already-loaded
     state without issuing Host reads. Expired heartbeats transition visibly to
     `EXECUTION_UNCONFIRMED`.
   - Snapshot failures and disconnects preserve last-known data as stale under
     explicit `DISCONNECTED` or `SNAPSHOT_UNAVAILABLE` states.
3. **Real model and tool event stream:**
   - A read-only Host projection (`listDirectorLiveEvents`) projects structured
     session events (`turn.started`, `model.streaming`, visible `part.delta`,
     `turn.completed`, `turn.failed`, `tool.updated`) and durable Director
     lifecycle records into the closed event vocabulary. Hidden chain-of-thought
     and credentials are excluded/redacted; unavailable streams show truthful
     pending/final states with zero fabricated model prose.
4. **Full bounded durable history (D5):**
   - `listDirectorHistory` paginates directly over `director-events.ndjson`
     with stable sequence cursors, bounded page sizes, oldest/newest navigation,
     project/category/model/job/error/blocker filters, exact totals, and restart
     replay.
5. **Correlated canonical conversations:**
   - `listDirectorConversations` correlates durable Director feedback/delivery
     records (`DirectorCampaignId`, `AuditRunId`, `DirectorFeedbackId`,
     `HostCommandId`, `TargetSessionId`, `SourceIdentity`, `WorkId`) with actual
     canonical session messages. Unavailable sessions show honest unavailable
     status; no synthetic replies are emitted.
6. **Separated operator interaction and valid provenance (D6–D7):**
   - Read-only status questions answer from authoritative Host snapshots/events
     as `SYSTEM STATUS` without spending a model call.
   - Talking to the Director model (`askDirectorModel`) uses the selected
     Director model via the existing Host `generateWorkspaceText` route with
     budget accounting, safety contract grounding, and durable persistence.
   - Sending an instruction to an executor session is explicitly labeled,
     normalizes Windows paths and `workspaceIdentity`, validates session
     ownership, and submits canonical operator provenance (`source: "operator_ingress"`)
     without forging `origin: "real_user"` or using unrecognized origins.
7. **Host reconnect and multi-window identity (D8):**
   - The console window controller tracks `HOST_ATTACHED -> HOST_DISCONNECTED ->
     RECONNECTING -> HOST_REATTACHED -> SNAPSHOT_RESTORED -> EVENT_REPLAY_COMPLETE`
     without spawning a Host or duplicating campaigns/jobs, and displays the
     attached Host identity explicitly.
8. **Continuous `UNTIL_CLEAN` orchestration and dashboard history hygiene:**
   - Stopping a campaign closes open iterations and settles unsettled budget
     reservations.
   - Freeing one of the four global audit slots wakes waiting campaigns across
     campaigns; `UNTIL_CLEAN` supports explicit opt-in uncapped model calls
     while still enforcing `NO_PROGRESS`, `costCeiling`, `Stop`, `hard_wait`,
     and the global cap of four concurrent audits.
   - Finished/stopped campaigns can be hidden/collapsed in the dashboard or
     archived via `archive` / `archiveFinished` while preserving immutable
     durable files on disk.

## 10.4 Supervisory invocation ownership

The Director reservation key identifies each supervisory invocation, including
schema correction. The Host's Agent service starts an isolated CLI worker
through the existing process manager for that invocation. The ordinary executor
session and the other model routes retain their own workers.

```text
durable reservation -> isolated CLI -> provider
deadline / Stop -> cancellation RPC -> worker tree shutdown -> release slot
                 -> fence the result and retain uncertain consumption
```

The result deadline fences delivery immediately. A scheduler slot is released
after the Host confirms worker cleanup. If the OS cannot confirm cleanup, the
Host retains ownership and retries cleanup without issuing another request
through that slot. Restart accounts for outstanding reservations as uncertain.
The same Host rules apply to both desktop and replayable clients.
Pre-reservation campaign budgets retain the spent calls already recorded.
Unattributed reservations are carried forward as uncertain consumption.

The shared workspace identity collector hashes oversized source by streaming
its bytes. Explicit scan limits still yield partial evidence. Git-tracked
source remains in the content digest even when repository discovery can prune
a Git-ignored build directory. The Host reports collection limitations and
requires an authoritative identity before source-dependent execution.

An attached AUDIT 1x follows the latest eligible source at a safe executor
boundary. Its queue identity and acceptance criteria remain fixed. A replacement
executor is accepted after the owning mission binds it. An explicit snapshot
request retains its source identity and closes as unavailable if the live tree
can no longer supply that snapshot. Changed acceptance criteria supersede the
attachment. Findings remain under the owning mission until a clean audit or
an explicit terminal outcome. Cancelling an attachment withdraws the request
without cancelling the mission's independent audit.

Live and recovered executor completions use the same Host reader for the
turn, response, original task, source, and tool-result identities. A repeated
event may enrich the latest handback with newly available authentic context.
The session-events protocol validates the CLI's execution start and tool
capability fields so these events travel in the same response as completion.
The acceptance provider implements both the executor's streaming calls and
the Director's ordinary JSON completion calls.
If the session is cold or a live event is absent, the Host reads the existing
terminal turn, transcript and tool usage rows without activating the session.
The session and workspace must match the bound executor. The recovered event
uses the original turn identity and a freshly observed source identity.

A completed audit wave can outlive the live audit view. The Host excludes its
session using durable audit job ownership and the admitted audit producer on
the turn. A different session can reopen a watched project as new work only
after a genuine operator turn. Both paths use the turn's own operator input
when available. Cold recovery can also follow explicit input ancestry. A
later target update cannot supply the objective for an earlier turn. If task
ancestry is absent, the campaign keeps its recorded task and the handback
reports the gap.

## 11. Non-goals

- No code edits before this spec (R001).
- No second model client, engine, scheduler, or renderer timer.
- No forged authority, no bypass of Stop/hard-wait, no auto-push of the wiki.

## 12. Requirement traceability

| Requirement | Covered by section |
|---|---|
| R001 spec before code | this document |
| R002 shared contracts | §3 |
| R003 model binding | §4 |
| R004 prompt policy | §5 |
| R005 completion + remediation | §6 |
| R006 audit + stops | §7 |
| R007 sidebar + panel | §8 |
| R008 localization + docs | §9 |
| R009 tests T1–T24 | §10 |
| R010 packaged E2E | §10 |
