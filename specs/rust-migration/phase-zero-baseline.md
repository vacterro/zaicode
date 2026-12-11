# Rust migration — Phase Zero working baseline (SRC-559 / WAVE A)

Recorded 2026-12-06. This is the reference a port is compared against; historical
numbers in the handoff are not treated as the current baseline.

## Source generation

- Outer SAIPEN project: `V:\___VAC\__K\__CODE\_AI_STUFF_AGENTIC\_ZAICODE`
- Product repository: `V:\___VAC\__K\__CODE\_AI_STUFF_AGENTIC\_ZAICODE\zcode`
- Product git HEAD: `6a293bdc3` (`chore(build): stop tracking a machine-layout bundle log`)
- Working tree: dirty migration campaign state (this ticket's changes included);
  the outer project records a tree identity on every SAIPEN transition.
- Remotes: `backup` (github.com/vacterro/zaicode), `gitlab` (gitlab.com/vacuum34/zaicode).

## Executable / payload identity (staged build produced by this ticket batch)

- `packages/desktop/dist-next/win-unpacked/ZAICODE.exe`
  sha256 `4d2e573f9543507c2453773a97e8fa0f32c126bebeac82f5b23f04258bc6a154`
- `packages/desktop/dist-next/win-unpacked/resources/app.asar`
  sha256 `a8cab7d8ff9c4d4f795a14d8810bfd7582a8033ffc8d6374e9ac6b8efdae0f08`
- Installer: `dist-next/ZAICODE-0.0.3-win-x64_TEST.exe` (179.7 MiB, under the
  500 MiB gate) + blockmap; boot gate PASS on a throw-away profile (29 Settings
  sections, 0 console errors, 0 uncaught exceptions).
- Installed generation (as of 2026-12-05T20:02Z): `packages/desktop/dist/win-unpacked/ZAICODE.exe`,
  package revision `6a293bdc…`, `SOURCE_CHANGED_AFTER_BUILD` with 994 changed
  files — the staged build above supersedes it after an operator restart.

## Persistence

`~/.zcode/cli/db/db.sqlite` (live, 2026-12-06) tables in use:
`session`, `session_entry`, `session_input`, `session_target`, `session_purge`,
`session_runtime_presence`, `message`, `part`, `todo`, `permission`,
`input_history`, `model_usage`, `turn_usage`, `tool_usage`, `local_setting`,
`workflow_*`, `dwf_*`, `session_task_link`, `zcode_database_identity`,
`schema_migration`.
Retention default: `autoCleanupEnabled: true, retentionMinutes: 30`
(`packages/shared/src/zcode-protocol/storage.ts`). T-744 adds
`session-trash/<sessionId>.json.gz` snapshots before any hard delete and a 7-day
prune window.

Task index: `~/.zcode/v2/tasks-index.sqlite` (`tasks`, `projects`, `project_roots`,
`task_groups*`, automations/off-peak tables). It is a separate database and is not
part of the session store's atomic writes.

## Protocol surface

- V4 commands/events: `packages/shared/src/zcode-protocol-v4/command.ts`,
  `.../event.ts`, projections in `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/`.
- Session store port: `apps/zcode-cli/packages/adapters/src/storage/session-store/`.
- Desktop IPC: `packages/desktop/src/main/*`, preload bridge, `packages/rpc`.

## Behavioral evidence to compare against

- UI family on the current tree: 2,791 pass / 1 load-sensitive failure / 4 skipped
  (`packages/ui`, `test/zaicode*.test.ts`); the failing timing test differs per run
  and passes isolated — record fresh numbers for any port comparison, do not
  freeze a flaky test as a baseline.
- T-717 performance matrix: B01–B20 paired baseline/current receipts, including
  B10/B11 process-sampling reads (current mean read 386.4 ms, 2 distinct snapshots
  over 14 reads) in `.saipen/evidence/T-717/`.
- T-728: workspace tree fingerprint measured 12 m 42.1 s over 786,524 files
  before the fix; the outer SAIPEN runtime still fingerprints this tree on
  transitions — not a ZAICODE product cost, and not a pilot candidate until the
  SAIPEN runtime is upgraded.
- T-729/T-731/T-741: turn latency ledger, per-event initialisation/elapsed
  timing, and reasoning-duration evidence — the correctness reference for any
  runtime timing port.
- UI captures: `.saipen/evidence/T-258-transcript/`, `.saipen/evidence/T-735/`,
  `.saipen/evidence/T-743/packaged/guide-steered.png`, `.saipen/evidence/T-744/packaged/`.

## Known defects that must not be reproduced as requirements

SessionNotFound hard-delete loss (T-744, fixed by trash snapshot; live-app restart
pending), tray reveal freezes (T-735, partial), repeated Auto Continue incidents
(T-744 durable ledger), non-preemptive Suuna and pending-guide edit/cancel
(T-743), event timing drift (T-741), Reviewer per-project policy (T-742). A Rust
port is compared against the corrected behavior, never the defect.
