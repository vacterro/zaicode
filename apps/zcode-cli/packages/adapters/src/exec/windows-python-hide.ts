import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const WINDOWS_HIDE_SUBPROCESS_ENV = "ZCODE_WINDOWS_HIDE_SUBPROCESS";
const HELPER_DIR_NAME = "zcode-win-pyhide-v1";
const SITECUSTOMIZE_FILE = "sitecustomize.py";

// On Windows, a process created with CREATE_NO_WINDOW (e.g. a GUI host running
// a Python hook or SAIPEN CLI with windowsHide: true) has no console attached.
// Any child console executable spawned by Python's subprocess without explicit
// CREATE_NO_WINDOW allocates a brand-new visible conhost window and steals
// foreground focus. Injecting this idempotent sitecustomize onto PYTHONPATH
// applies CREATE_NO_WINDOW across the whole Python subprocess tree without
// mutating external hook scripts (preserving broker SHA-256 verification).
const SITECUSTOMIZE_SOURCE = `# zcode-win-pyhide-v1
import os

if os.name == "nt" and os.environ.get("${WINDOWS_HIDE_SUBPROCESS_ENV}") == "1":
    try:
        import subprocess as _sp

        _orig_init = _sp.Popen.__init__
        if not getattr(_orig_init, "_zcode_win_hide", False):
            _CNW = getattr(_sp, "CREATE_NO_WINDOW", 0x08000000)
            _MASK = (
                _CNW
                | getattr(_sp, "CREATE_NEW_CONSOLE", 0x00000010)
                | getattr(_sp, "DETACHED_PROCESS", 0x00000008)
            )

            def _zcode_quiet_popen_init(self, *args, **kwargs):
                flags = int(kwargs.get("creationflags", 0) or 0)
                if (flags & _MASK) == 0:
                    kwargs["creationflags"] = flags | _CNW
                return _orig_init(self, *args, **kwargs)

            _zcode_quiet_popen_init._zcode_win_hide = True
            _sp.Popen.__init__ = _zcode_quiet_popen_init
    except Exception:
        pass
`;

let cachedHelperDir: string | null | undefined;

export function ensureWindowsPythonNoWindowDir(): string | null {
  if (cachedHelperDir !== undefined) return cachedHelperDir;
  try {
    const dir = join(tmpdir(), HELPER_DIR_NAME);
    const file = join(dir, SITECUSTOMIZE_FILE);
    mkdirSync(dir, { recursive: true });
    let existing = "";
    try {
      existing = readFileSync(file, "utf8");
    } catch {
      existing = "";
    }
    if (existing !== SITECUSTOMIZE_SOURCE) {
      writeFileSync(file, SITECUSTOMIZE_SOURCE, "utf8");
    }
    cachedHelperDir = dir;
    return dir;
  } catch {
    cachedHelperDir = null;
    return null;
  }
}

function findEnvKeyCaseInsensitive(env: Record<string, string | undefined>, target: string): string | undefined {
  const lower = target.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === lower);
}

export function applyWindowsPythonNoWindowEnv(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") return;
  const dir = ensureWindowsPythonNoWindowDir();
  if (!dir) return;
  const flagKey = findEnvKeyCaseInsensitive(env, WINDOWS_HIDE_SUBPROCESS_ENV);
  if (flagKey && flagKey !== WINDOWS_HIDE_SUBPROCESS_ENV) delete env[flagKey];
  env[WINDOWS_HIDE_SUBPROCESS_ENV] = "1";

  const pyPathKey = findEnvKeyCaseInsensitive(env, "PYTHONPATH");
  const current = (pyPathKey ? env[pyPathKey] : undefined) ?? "";
  if (pyPathKey && pyPathKey !== "PYTHONPATH") delete env[pyPathKey];
  const entries = current
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const normalizedTarget = dir.toLowerCase();
  if (!entries.some((entry) => entry.toLowerCase() === normalizedTarget)) {
    entries.unshift(dir);
  }
  env.PYTHONPATH = entries.join(";");
}
