# Queue recovery and adaptive dispatch

ZaicodeJobService owns ordinary jobs. Audit and Director rows keep their existing dispatch fences and recovery owner (the Director's strategy ladder over finding fingerprints). The existing heartbeat and startup reaper inspect stopped runs when autorun is enabled and the workspace is on: leases interrupted by a restart, a graceful shutdown, worker crashes and transient provider failures. A blocked run is requeued by id, attempt and error. The same row survives until a new lease is claimed atomically. Cancellation wins over recovery. No second scheduler exists.

A runtime that dies mid-run sends no terminal for the turns it carried. The executor watches the workspace's agent runtime for the life of each run: when it becomes unavailable because it closed (`worker_crashed`), stopped answering and was recycled (`worker_crashed`), or was reclaimed or restarted by the host (`worker_exited`), that is the run's outcome, written once, after a 5 s grace in which a terminal the run already produced still wins; a later terminal of the same run is ignored. The app's own shutdown is not a crash: the queue records it as `interrupted_by_shutdown`.

## Progress is verified, never assumed

Elapsed time never counts as progress, and neither do heartbeats, tokens, tool calls or file changes. A stopped run made progress only when the host verified it:

- the workspace's trusted gates (`.zcode/audit-gates.json`, run by the host with argv and real exit codes) were measured after the run stopped and beat their best: every gate that ever passed for this job still passes and one that never passed passes now. Results are keyed by gate id and a digest of its command, so a gate rewritten by a worker (an `exit 0` in place of the tests) is a new gate; only the gates of the job's first measurement count, and a gate that disappears is a regression. Breaking a test and fixing it again proves nothing, so gates prove progress only finitely often; or
- delegated child jobs of this job completed during the run and asked for something not counted before: each completed task is kept as a signature of its normalized title and instructions, and the same task completed again is no new work.

Progress only steers retries. Completion is still decided by the task's own verification, never by a worker's report.

The ledger (`zaicode_jobs.recovery_json`, migration 0012) records each stopped run once: its kind, a normalized failure signature, the error and the strategy it ran with, the last eight failures, the best gate results, the signatures of counted helper tasks and the last verified progress. The operator's Resume resets the ladder in the same statement that requeues the job. An older build ignores the column.

## Strategy changes instead of identical retries

Every crash or interrupted run without verified progress raises the stall count, whatever its length; verified progress resets it.

1. The first stop resumes the same session.
2. The second resumes the same session and tells it the recorded failures and to change approach.
3. The third and later start a fresh worker in a new session, told not to trust earlier claims, to check the real state, diagnose independently, split the work and use helpers when delegation is offered. A job on a trusted free model starts fresh on the other one (DeepSeek and GLM swap), so the new worker is an independent model, not the same one again; a paid model the operator chose is never swapped.
4. The fourth stop without progress parks the job: blocked with `no_progress: ...`, naming the failures and the strategies tried. A parked job is never retried by time. It reopens when the project's revision (git HEAD) changes, checked every ten minutes, with the evidence strategy and its history; or when the operator resumes it, which gives it a new ladder.

Delays: a crash waits 30 s doubling per stall up to 4 min; the first restart interruption resumes at once. A graceful shutdown is neutral and resumes at once. Transient provider failures (throttling, 5xx) do not change strategy: they back off from 30 s up to 4 min, quota exhaustion from 5 min up to 40 min, and rely on the route fallback. Terminal task errors and operator stops never qualify. Before claim the host may hold a spent route; a hold consumes no run and must not hide independent queued work. A recovery run never replays a raw slash command.

## Admission

Existing concurrency settings are upper bounds. For automatic queue work, host headroom is a second bound: count live managed runtime roots via the existing agent service without child RPC, leave one logical CPU for the host, budget one GiB per additional job, and use actual CPU idle deltas when available. Allow one job to make progress under pressure. A backlog can grow the number of admitted workers as it ages, within resource bounds. Manual dispatch and Director admission keep their own contracts.

On wake or a clock jump, reconciliation renews this service instance's running leases before reaping foreign stale leases. A worker reporting a crash relinquishes its lease via the run outcome path. A new process always has a distinct host ID. Gate measurements are aborted when the service is disposed.
