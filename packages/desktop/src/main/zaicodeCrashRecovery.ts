/**
 * T-680: crash self-recovery policy.
 *
 * A renderer that dies from an OOM (or whose GPU process is killed) leaves the
 * window as a gray rectangle that never comes back: Electron does not reload a
 * dead renderer on its own, and the previous inline handler stopped reloading
 * entirely after five crashes in a minute — permanently dead, with no sentence
 * telling the operator what happened.
 *
 * This module is the decision table only. It never touches Electron, so every
 * branch (reload, degrade to safe boot, replace with a diagnostic page) is
 * testable without a window.
 */

/** Crashes inside this window count against the reload budget. */
export const ZAICODE_CRASH_WINDOW_MS = 60_000;

/** Reloads allowed inside the window before the app degrades to safe boot. */
export const ZAICODE_CRASH_RELOAD_CAP = 3;

/** Crashes allowed inside safe boot before the window is replaced by a page. */
export const ZAICODE_SAFE_BOOT_CRASH_CAP = 2;

/** A renderer that does not answer for this long is treated as hung. */
export const ZAICODE_UNRESPONSIVE_RECOVERY_MS = 15_000;

/**
 * One system wake may produce several Electron signals (`resume` and
 * `unlock-screen`, sometimes a display wake too). Reloads inside this window
 * belong to the same recovery and must not reload a second time.
 */
export const ZAICODE_SYSTEM_RESUME_RECOVERY_WINDOW_MS = 10_000;

/**
 * T-735: a window hidden to the tray can come back with a renderer that is
 * alive but no longer answers. Electron reports `unresponsive`, the window is
 * still not `isCrashed()`, and the crash-recovery plan is gated by the
 * launcher's auto-restart preference -- so a frozen window used to be shown
 * unchanged. A hung renderer is a presentation fault, not an app crash: one
 * bounded renderer reload recovers it (the session Host keeps running), and
 * this cooldown keeps a reveal from turning into a reload storm.
 */
export const ZAICODE_HUNG_RENDERER_RECOVERY_COOLDOWN_MS = 60_000;

export function shouldRecoverHungRenderer(input: {
  now: number;
  lastRecoveryAt: number;
  cooldownMs?: number;
}): boolean {
  const cooldownMs = input.cooldownMs ?? ZAICODE_HUNG_RENDERER_RECOVERY_COOLDOWN_MS;
  if (!Number.isFinite(input.now) || !Number.isFinite(input.lastRecoveryAt)) return false;
  if (input.lastRecoveryAt > 0 && input.now - input.lastRecoveryAt < cooldownMs) return false;
  return true;
}

/**
 * Should the application windows be reloaded after returning from sleep?
 *
 * Measured live (2026-11-30): after the monitors turned off and the machine
 * woke, the renderer kept its last projection while an open pane sat on
 * "connecting to session" forever and the session rows kept a STALL badge. The
 * host process had never stopped -- only the renderer's IPC/subscription link
 * had become a zombie that no timeout fires on. A renderer reload cold-restores
 * against the live host, which is the same recovery T-680 already trusts for a
 * dead renderer; this decides only WHEN that reload is due, so a burst of wake
 * signals is one reload, not a loop.
 */
export function shouldRecoverAfterSystemResume(input: {
  now: number;
  lastRecoveryAt: number;
  windowMs?: number;
}): boolean {
  const windowMs = input.windowMs ?? ZAICODE_SYSTEM_RESUME_RECOVERY_WINDOW_MS;
  if (!Number.isFinite(input.now) || !Number.isFinite(input.lastRecoveryAt)) return false;
  if (input.lastRecoveryAt > 0 && input.now - input.lastRecoveryAt < windowMs) return false;
  return true;
}

export interface ZaicodeCrashRecoveryState {
  recentCrashes: number;
  lastCrashAt: number;
  safeBoot: boolean;
}

export type ZaicodeCrashRecoveryAction = "ignore" | "reload" | "safe-boot" | "diagnostic";

export interface ZaicodeCrashRecoveryPlan {
  action: ZaicodeCrashRecoveryAction;
  state: ZaicodeCrashRecoveryState;
  /** One operator sentence for the log, the telemetry and the fallback page. */
  reason: string;
}

const INTENTIONAL_REASONS = new Set(["clean-exit", "killed"]);

export function initialZaicodeCrashRecoveryState(): ZaicodeCrashRecoveryState {
  return { recentCrashes: 0, lastCrashAt: 0, safeBoot: false };
}

/**
 * Decide what to do after a renderer/GPU death or a hung renderer.
 *
 * The app never "gives up": it reloads, then reloads with heavy surfaces
 * disabled (safe boot), and only after safe boot keeps crashing does it show a
 * diagnostic page — which is still a real page with the reason and a reload
 * button, never an unexplained gray window.
 */
export function planZaicodeCrashRecovery(input: {
  crashReason: string | null | undefined;
  now: number;
  state: ZaicodeCrashRecoveryState;
  autoRestart: boolean;
}): ZaicodeCrashRecoveryPlan {
  const { now, state } = input;
  const reason = typeof input.crashReason === "string" ? input.crashReason.trim() : "";

  if (!input.autoRestart) {
    return {
      action: "ignore",
      state,
      reason: "automatic restart is disabled in the launcher preferences",
    };
  }
  if (!reason || INTENTIONAL_REASONS.has(reason)) {
    return {
      action: "ignore",
      state,
      reason: reason ? `intentional exit (${reason})` : "no crash reason reported",
    };
  }

  const withinWindow = now - state.lastCrashAt >= 0 && now - state.lastCrashAt <= ZAICODE_CRASH_WINDOW_MS;
  const recentCrashes = withinWindow ? state.recentCrashes + 1 : 1;
  const next = { recentCrashes, lastCrashAt: now, safeBoot: state.safeBoot };
  const label = `renderer died (${reason}) ${recentCrashes}x in the last minute`;

  if (!next.safeBoot) {
    if (recentCrashes <= ZAICODE_CRASH_RELOAD_CAP) {
      return { action: "reload", state: next, reason: `${label}; reloading` };
    }
    // Safe boot gets its own small budget: the reload count restarts, so the
    // degraded mode is judged on its own behaviour rather than on the crashes
    // that preceded it.
    return {
      action: "safe-boot",
      state: { recentCrashes: 0, lastCrashAt: now, safeBoot: true },
      reason: `${label}; reloading in safe boot`,
    };
  }
  if (recentCrashes <= ZAICODE_SAFE_BOOT_CRASH_CAP) {
    return { action: "reload", state: next, reason: `${label}; still in safe boot` };
  }
  return {
    action: "diagnostic",
    state: next,
    reason: `${label}; safe boot also crashes, showing the diagnostic page`,
  };
}

/**
 * The page shown when even safe boot cannot keep a renderer alive. Inline CSS
 * only: it has to render with the same broken heap that produced the crash.
 */
export function buildZaicodeCrashDiagnosticPage(input: {
  reason: string;
  crashes: number;
  logDirectory?: string | null;
}): string {
  const escape = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const logLine = input.logDirectory
    ? `<p class="meta">Logs: ${escape(input.logDirectory)}</p>`
    : "";
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>ZAICODE recovery</title>
<style>
html,body{margin:0;height:100%;background:#3a3a3a;color:#e8e8e8;font:13px/1.5 Verdana,sans-serif}
main{max-width:640px;margin:0 auto;padding:48px 24px}
h1{font-size:16px;margin:0 0 12px}
p{margin:0 0 10px}
.meta{color:#a8a8a8;font-family:Consolas,monospace;font-size:12px}
button{margin-top:16px;padding:6px 14px;background:#2d2d2d;color:#e8e8e8;border:1px solid #6a6a6a;font:inherit;cursor:pointer}
</style></head>
<body><main>
<h1>ZAICODE stopped recovering on its own</h1>
<p>The window process crashed ${input.crashes} time(s) and safe boot did not help. Your sessions and files are untouched; only this window is affected.</p>
<p class="meta">${escape(input.reason)}</p>
${logLine}
<p>Close ZAICODE and start it again. If it keeps happening, the crash archive in the logs folder names the failing component.</p>
<button onclick="location.reload()">Reload this window</button>
</main></body></html>`;
}
