# T-511: Storage cleanup acknowledgement UI

## Scope and ownership

`ZaicodeStorageSettingsSection` projects the existing `cleanStorageNow()` result. `SqliteSessionStore` and `StorageCoordinator` remain the maintenance owners; this change adds no accepted state, persistence, command, dependency, or type mirror. Existing component state holds only the current notice and in-flight flags. A small pure UI helper formats one acknowledgement; both the persistent banner and toast consume that same notice.

```text
Clean Now
    |
existing agentService.cleanStorageNow()
    |
backend maintenance owner / typed acknowledgement
    |
pure notice projection
    |
component banner + toast
    |
existing getStorageStatus() refresh
```

Keep Desktop/Web service injection unchanged. A status refresh must not turn a failed acknowledgement into success. Transport exceptions remain errors; the in-flight flag is cleared in `finally`. Backend files, mirrored result types, Git, and SAIPEN STATE/BOARD/LOG are outside this UI implementation's write scope.

## Acknowledgement rules

- `completed`: success for the logical cleanup pass only, not proof that every eligible session was removed or that SQLite files shrank.
- `disabled`: informational notice explaining storage policy, retention, and manual-cleanup settings; no completed-pass claim.
- `skipped_active_work`: informational notice explaining active-work protection and retry after active work finishes; no completed-pass claim.
- `failed`: error notice. Preserve the exact returned `error` diagnostic; if absent, explicitly report that no error detail was returned.
- Missing, malformed, or future status: fail-closed error notice containing the returned status. Never assume completion.
- Logical deleted-session count, protected-active count, and pass duration are separate from measured physical bytes reclaimed. Missing, invalid, negative, or nonfinite byte measurements are unknown, never inferred zero. A measured zero is displayed as zero.
- Render an exact remaining-eligible count only when `remainingEligibleKnown === true` and the count is a nonnegative safe integer. Missing/false known flags and invalid counts render unknown, even if `remainingEligible` is zero.
- Parent-owned optional `compactionStatus` values `completed`, `deferred`, `failed`, and `not_needed` have distinct copy. Deferred compaction explains that deleted rows may still occupy disk space. Preserve `compactionReason` independently from cleanup diagnostics. Missing/future values render unknown, never compaction success. Logical cleanup severity continues to follow the cleanup status, not inferred compaction success.
- Current status displays DB, WAL, SHM, and total file sizes together. Do not equate deleted rows or freelist estimates with physical bytes reclaimed.

## Presentation and migration

Reuse existing component primitives, injected services, semantic color tokens, and `text-ui-*` typography. Notices remain visible in the existing banner; error/status accessibility roles and wrapping support long translated diagnostics. No global palette, font, animation, layout, or platform changes. Read repository `DESIGN.md` and the bound SAIPEN `UI.md`; rendered Golden Default, anti-aliasing, viewport, and focus compliance are not established by source checks.

All new or changed messages use the existing `settings.zaicodeStorage.*` keys in en-US, et-EE, ru-RU, and zh-CN with matching placeholders. Legacy acknowledgements lacking compaction or remainder-known fields remain explicitly unknown. Protocol/result-type additions belong to the parent implementation, not this helper.

## Acceptance and evidence

1. Run new `node:assert/strict` helper tests RED before the production fix, then GREEN using the installed `pnpm --filter @zcode/ui exec node --import tsx --test test/zaicodeStorageSettings.test.ts` entry.
2. Cover every cleanup status, missing/future status, missing/false/true remainder knowledge, zero/positive/invalid byte measurements, every compaction status including legacy/future values, and exact cleanup/compaction diagnostics.
3. Verify all four locales contain the new keys and equivalent interpolation placeholders.
4. A source-binding regression must read the actual component and verify `handleCleanNow` routes the returned result through the pure helper into banner severity/text and toast, with no unconditional success. Verify the DB/WAL/SHM/total rendering bindings. This is source-binding evidence, not runtime rendering or E2E proof.
5. Save actual command, cwd, stdout/stderr, exit code, and RED/GREEN test counts under the workspace's `.saipen/evidence/T-511-ui-*.log`. Run lint, typecheck, and baseline-aware architecture checks; report observed failures separately.
6. Runtime acceptance remains unverified: injected disabled/skipped/failed/unknown/completed acknowledgements through an actual rendered Clean Now interaction, persistent notice, measured bytes, deferred compaction, file-size labels, accessibility, all locales, and narrow viewport. Do not control a real user's foreground, mouse, keyboard, or browser during this task.
