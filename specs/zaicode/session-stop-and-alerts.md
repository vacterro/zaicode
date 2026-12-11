# Session stop and alerts

The CLI command handler requests cancellation of the current foreground execution. Compact and older executions use the same command with the session abort controller. A pending goal read or persistence write must not delay that cancellation. The acknowledgement still follows the goal pause. A changed execution token prevents cancelling a successor that was never selected.

The sessions index owns the notification baseline. Initial snapshots and replay recovery can load historical terminal states. The renderer sets its baseline from those states and emits completion and failure alerts for the subsequent live edges.
