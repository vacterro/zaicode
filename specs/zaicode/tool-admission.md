# Tool admission and verification

The runtime must not scan the workspace for a command that cannot produce
a verification receipt. Use the same shell segment and runner rules during
admission and receipt analysis. Only possible verification calls share a
pre-execution generation within a batch. Keep post-execution validation,
including source stability, exit status, target and policy checks.

The packaged CLI must resolve the shared owned-process registry directly
so admission tests exercise the same ownership tracking as desktop.
