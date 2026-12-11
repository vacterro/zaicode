import assert from "node:assert/strict";
import test from "node:test";
import {
  admitHostExecutionLease,
  getZaicodeHostAdmissionStatus,
  globalHostExecutionLeases,
  isHostExecutionInFlight,
  resetZaicodeHostAdmissionStatus,
} from "../src/zaicode/zaicodeBackgroundSupervisor.js";
import type { ZaicodeHostExecutionLeaseResult } from "@zcode/shared";

/**
 * SRC-372/T-520 P0-C: `admitHostExecutionLease` used to fall back to the
 * renderer-local localStorage lease whenever the Host bridge was absent, so a
 * desktop window with an old or broken preload silently replaced atomic Host
 * admission with a read-modify-write between windows. A desktop shell that
 * cannot reach the Host must refuse; only a runtime with no desktop shell at
 * all may keep the local lease.
 */

type Shell = Record<string, unknown>;

function installDesktopShell(shell: Shell | undefined): void {
  (globalThis as { window?: { zcode?: Shell } }).window = shell ? { zcode: shell } : {};
}

function uninstallDesktopShell(): void {
  delete (globalThis as { window?: unknown }).window;
}

function hostLeaseResult(outcome: string): ZaicodeHostExecutionLeaseResult {
  return { outcome, lease: null } as ZaicodeHostExecutionLeaseResult;
}

function reset(): void {
  globalHostExecutionLeases.clear();
  uninstallDesktopShell();
  resetZaicodeHostAdmissionStatus();
}

test("an older preload without the lease surface refuses instead of using localStorage", async (t) => {
  t.after(reset);
  reset();
  installDesktopShell({ openExternal: async () => undefined });

  const admission = await admitHostExecutionLease("proj_old", "sess_old", "auto-goal:1", 1);

  assert.equal(admission, null, "no admission without a Host");
  assert.equal(isHostExecutionInFlight("sess_old"), false, "no renderer-local lease was invented");
  const status = getZaicodeHostAdmissionStatus();
  assert.equal(status.capability, "unavailable");
  assert.equal(status.lastRefusal?.kind, "bridge_incompatible");
});

test("a disconnected Host bridge refuses instead of degrading", async (t) => {
  t.after(reset);
  reset();
  installDesktopShell({
    acquireHostExecutionLease: async () => {
      throw new Error("ipc channel closed");
    },
  });

  const admission = await admitHostExecutionLease("proj_down", "sess_down", "auto-goal:1", 1);

  assert.equal(admission, null);
  assert.equal(isHostExecutionInFlight("sess_down"), false);
  assert.equal(getZaicodeHostAdmissionStatus().lastRefusal?.kind, "bridge_error");
  assert.match(getZaicodeHostAdmissionStatus().lastRefusal?.detail ?? "", /ipc channel closed/);
});

test("a Host durability refusal is visible and admits nothing", async (t) => {
  t.after(reset);
  reset();
  installDesktopShell({
    acquireHostExecutionLease: async () => hostLeaseResult("REFUSED_STATE_UNAVAILABLE"),
  });

  const admission = await admitHostExecutionLease("proj_state", "sess_state", "auto-goal:1", 1);

  assert.equal(admission, null);
  assert.equal(getZaicodeHostAdmissionStatus().lastRefusal?.kind, "host_refused");
  assert.match(getZaicodeHostAdmissionStatus().lastRefusal?.detail ?? "", /durability fail-closed/);
});

test("a capable Host remains the authority", async (t) => {
  t.after(reset);
  reset();
  const granted = {
    outcome: "ADMITTED",
    lease: {
      leaseId: "lease-host-1",
      projectKey: "proj_host",
      sessionId: "sess_host",
      commandId: "auto-goal:1",
      sweepGeneration: 1,
      ownerId: "2",
      hostGeneration: "host-1",
      state: "attempted",
      revision: 1,
      requestedAt: 1,
      acceptedAt: null,
      settledAt: null,
      expiresAt: 60_001,
      ttlMs: 60_000,
      releaseRequested: false,
    },
  } as ZaicodeHostExecutionLeaseResult;
  let releases = 0;
  installDesktopShell({
    acquireHostExecutionLease: async () => granted,
    releaseHostExecutionLease: async () => {
      releases += 1;
      return granted;
    },
  });

  const admission = await admitHostExecutionLease("proj_host", "sess_host", "auto-goal:1", 1);

  assert.ok(admission);
  assert.equal(admission.leaseId, "lease-host-1");
  assert.equal(getZaicodeHostAdmissionStatus().capability, "host");
  await admission.release();
  assert.equal(releases, 1, "completion still goes through the Host");
});

test("a runtime with no desktop shell keeps the supported local lease", async (t) => {
  t.after(reset);
  reset();

  const admission = await admitHostExecutionLease("proj_web", "sess_web", "auto-goal:1", 1);

  assert.ok(admission, "the hostless runtime is an explicit capability, not a downgrade");
  assert.equal(getZaicodeHostAdmissionStatus().capability, "hostless");
  assert.equal(isHostExecutionInFlight("sess_web"), true);
  await admission.release();
  assert.equal(isHostExecutionInFlight("sess_web"), false);
});
