# Managed Windows suite startup

The packaged desktop recognizes the suite by its own executable layout and
install/payload-meta.json paired with the managed policy in install/install-state.json. A shell variable cannot opt in or opt out.
The main process resets inherited SAIPEN and SAIMAIL selectors before importing
preferences, starts no global installers and writes no user environment settings.
Main → host → CLI inherit ZAICODE_INSTALL_POLICY=MANAGED_INSTALL and
ZAICODE_INSTALL_ROOT plus private absolute paths from the shared Node resolver.
Missing private files mean unavailable. Never recover through machine launchers,
user hooks, project STATE bindings or forced broker replacement. The authority
engine retains ownership of trust and per-request session assignment.

After winning the single-instance lock, the managed desktop pairs a local desk
and mailbox under userData on first use. A stored mailbox choice (including
null), unreadable settings or an existing external selection preclude automatic
setup. Only successful pairing publishes the workspace. A failure permits
standalone startup and a retry. No account connection or external send occurs.
Unmarked developer builds retain existing discovery and explicit opt-in.

Exercise two independent roots, stale mixed-case selectors, direct launch,
missing companions, explicit OFF, repeated startup and local delivery.

The managed router uses the packaged 9router only. Desktop allocates a loopback
port on first use and admits a management endpoint only after its listener PID
matches the running child. Stopping or replacing that child revokes access.
Automatic selection ignores shared mode settings and external package overrides.
Managed startup skips account-level font installation. A pending or inconsistent
suite identity must be repaired before direct desktop launch.
