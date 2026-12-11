import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildZaicodeCrashDiagnosticPage,
  initialZaicodeCrashRecoveryState,
  planZaicodeCrashRecovery,
  shouldRecoverAfterSystemResume,
  ZAICODE_CRASH_RELOAD_CAP,
  ZAICODE_CRASH_WINDOW_MS,
  ZAICODE_SAFE_BOOT_CRASH_CAP,
  ZAICODE_SYSTEM_RESUME_RECOVERY_WINDOW_MS,
} from "../src/main/zaicodeCrashRecovery.js";

/**
 * T-680: after an out-of-memory renderer death ZAICODE froze into an empty gray
 * window. The old handler stopped reloading after five crashes and said nothing.
 * The app must always do something: reload, degrade to safe boot, and finally
 * show a page that names the failure.
 */

const NOW = 1_800_000_000_000;

test("T-680: an intentional exit or a disabled preference is not a crash", () => {
  for (const reason of ["clean-exit", "killed", "", null, undefined]) {
    for (const autoRestart of [true, false]) {
      const plan = planZaicodeCrashRecovery({
        crashReason: reason as never,
        now: NOW,
        state: initialZaicodeCrashRecoveryState(),
        autoRestart,
      });
      assert.equal(plan.action, "ignore", `reason ${String(reason)} / autoRestart ${autoRestart}`);
    }
  }
  const disabled = planZaicodeCrashRecovery({
    crashReason: "oom",
    now: NOW,
    state: initialZaicodeCrashRecoveryState(),
    autoRestart: false,
  });
  assert.equal(disabled.action, "ignore");
  assert.match(disabled.reason, /automatic restart is disabled/);
});

test("T-680: the first crash reloads the window", () => {
  const plan = planZaicodeCrashRecovery({
    crashReason: "oom",
    now: NOW,
    state: initialZaicodeCrashRecoveryState(),
    autoRestart: true,
  });
  assert.equal(plan.action, "reload");
  assert.equal(plan.state.recentCrashes, 1);
  assert.equal(plan.state.safeBoot, false);
});

test("T-680: repeated crashes inside the window degrade to safe boot instead of giving up", () => {
  let state = initialZaicodeCrashRecoveryState();
  for (let attempt = 1; attempt <= ZAICODE_CRASH_RELOAD_CAP; attempt++) {
    const plan = planZaicodeCrashRecovery({
      crashReason: "crashed",
      now: NOW + attempt,
      state,
      autoRestart: true,
    });
    assert.equal(plan.action, "reload", `attempt ${attempt}`);
    state = plan.state;
  }
  const beyond = planZaicodeCrashRecovery({
    crashReason: "crashed",
    now: NOW + ZAICODE_CRASH_RELOAD_CAP + 1,
    state,
    autoRestart: true,
  });
  assert.equal(beyond.action, "safe-boot", "the app never silently stops recovering");
  assert.equal(beyond.state.safeBoot, true);
});

test("T-680: safe boot still retries, and only then shows the diagnostic page", () => {
  // Safe boot starts with a fresh budget: its own crashes decide the next step.
  let plan = planZaicodeCrashRecovery({
    crashReason: "oom",
    now: NOW,
    state: { recentCrashes: 0, lastCrashAt: 0, safeBoot: true },
    autoRestart: true,
  });
  assert.equal(plan.action, "reload");
  assert.equal(plan.state.safeBoot, true);
  assert.equal(plan.state.recentCrashes, 1);

  let state = plan.state;
  // The first safe-boot reload above already consumed one unit of the budget.
  for (let attempt = 0; attempt < ZAICODE_SAFE_BOOT_CRASH_CAP - 1; attempt++) {
    plan = planZaicodeCrashRecovery({
      crashReason: "oom",
      now: NOW + 10 + attempt,
      state,
      autoRestart: true,
    });
    state = plan.state;
    assert.equal(plan.action, "reload");
  }
  const final = planZaicodeCrashRecovery({
    crashReason: "oom",
    now: NOW + 100,
    state,
    autoRestart: true,
  });
  assert.equal(final.action, "diagnostic");
});

test("T-680: a crash after the window resets the budget", () => {
  const plan = planZaicodeCrashRecovery({
    crashReason: "oom",
    now: NOW + ZAICODE_CRASH_WINDOW_MS + 1,
    state: { recentCrashes: 9, lastCrashAt: NOW, safeBoot: false },
    autoRestart: true,
  });
  assert.equal(plan.action, "reload");
  assert.equal(plan.state.recentCrashes, 1);
});

test("T-680: the fallback page is a real page with the reason and an escaped payload", () => {
  const html = buildZaicodeCrashDiagnosticPage({
    reason: 'renderer died (<script>alert("x")</script>) 4x',
    crashes: 4,
    logDirectory: "C:\\Users\\me\\AppData\\Roaming\\ZAICODE\\logs",
  });
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /stopped recovering/);
  assert.match(html, /4 time\(s\)/);
  assert.match(html, /Reload this window/);
  assert.ok(html.includes("&lt;script&gt;"), "the crash text is escaped, never executed");
  assert.ok(!html.includes("<script"), "no live script tag from the crash text");
  assert.match(html, /Logs: C:\\Users\\me\\AppData\\Roaming\\ZAICODE\\logs/);
});

test("T-686/wake: one wake reloads the windows, a burst of wake signals does not", () => {
  // First wake after a sleep: reload.
  assert.equal(shouldRecoverAfterSystemResume({ now: NOW, lastRecoveryAt: 0 }), true);
  // `unlock-screen` arriving right after `resume` is the same recovery.
  assert.equal(
    shouldRecoverAfterSystemResume({ now: NOW + 1_000, lastRecoveryAt: NOW }),
    false,
  );
  // A later, genuinely new sleep/wake is a new recovery.
  assert.equal(
    shouldRecoverAfterSystemResume({
      now: NOW + ZAICODE_SYSTEM_RESUME_RECOVERY_WINDOW_MS,
      lastRecoveryAt: NOW,
    }),
    true,
  );
  // Garbage clocks never produce a reload loop.
  assert.equal(shouldRecoverAfterSystemResume({ now: Number.NaN, lastRecoveryAt: NOW }), false);
});
