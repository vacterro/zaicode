# Custom Sessions Storage Directory (`sessionsStorageDir`)

## Purpose

Allow ZAICODE operators to store the SQLite sessions database (`db.sqlite`, `-wal`, `-shm`) in any custom directory or drive instead of `~/.zcode/cli/db/db.sqlite`.

## Configuration & Persistence

- `AppSettings.sessionsStorageDir?: string` stored in bootstrap `~/.zcode/v2/setting.json`.
- Empty / cleared value restores the default `~/.zcode/cli/db/db.sqlite` location.
- Validation in `settingService.updateSessionsStorageDir(newDir, options)`:
  - Non-empty path must be an absolute filesystem path.
  - Must pass `validateDataBaseDirTarget` (refuses Windows app installation directories).
  - Target directory is created (`mkdir({ recursive: true })`) and verified writable before persisting.
- Optional migration (`copyExisting`, default `true`):
  - If `<targetDir>/db.sqlite` already exists, never overwrite it (`reusedExisting: true, copied: false`).
  - If `<targetDir>/db.sqlite` does not exist and the current active `db.sqlite` exists, create a consistent snapshot via `VACUUM INTO` (atomic temp file -> rename, with fallback to copying `db.sqlite` and `-wal`/`-shm`).
- Takes effect on next app restart so all Host and Agent processes in a running session stay on one consistent database without split-brain.

## Runtime Propagation

1. `desktopDataBaseDirBootstrap.ts` reads `sessionsStorageDir` early from bootstrap `setting.json` and calls `setSessionsStorageDir()`.
2. `packages/desktop/src/main/index.ts` mirrors `bootstrapSettings.sessionsStorageDir` before spawning Host processes.
3. `desktopRuntimeEnv.ts` injects `ZCODE_SESSIONS_STORAGE_DIR` and `ZCODE_SESSION_DB_PATH=<sessionsStorageDir>/db.sqlite` into Host process env.
4. `hostDatabaseStartup.ts`, `zcode-cli` (`env-config.adapter.ts` & `session-store/paths.ts`), and `zaicodeStatsSources.ts` all honor `ZCODE_SESSION_DB_PATH` / `ZCODE_SESSIONS_STORAGE_DIR`.

## UI

- Exposed in Settings -> Storage & Retention (`ZaicodeStorageSettingsSection.tsx`) and General Settings (`settingsPageHelpers.tsx`) via `SessionsStorageDirControl`.
- Supports both direct path input/paste and native folder picker (`platform.selectDirectory()`), copy-existing toggle, Save, and Reset to default.
