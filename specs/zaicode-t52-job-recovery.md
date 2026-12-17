# Queue recovery and adaptive dispatch

ZaicodeJobService owns ordinary jobs. Audit and Director rows keep their existing dispatch fences and recovery owner. The existing heartbeat and startup reaper inspect interrupted leases, worker crashes and transient provider failures when autorun is enabled and the workspace is on. A blocked run is requeued by id, attempt and error. The same row and session survive until a new lease is claimed atomically. Cancellation wins over recovery. No database migration or second scheduler is needed.

Repeated external failures increase delay, with longer cooldown for quota exhaustion. Before claim the host may hold a spent route. A hold consumes no run and must not hide independent queued work. Terminal task errors and operator stops never qualify. Existing concurrency settings are upper bounds.

For automatic queue work, host headroom is a second bound below configured concurrency. Count live managed runtime roots via the existing agent service without child RPC, leave one logical CPU for the host, budget one GiB per additional job, and use actual CPU idle deltas when available. Allow one job to make progress under pressure. A backlog can grow the number of admitted workers as it ages, within resource bounds. Manual dispatch and Director admission keep their own contracts.

On wake or a clock jump, reconciliation renews this service instance's running leases before reaping foreign stale leases. A worker reporting a crash relinquishes its lease via the run outcome path. A new process always has a distinct host ID.
