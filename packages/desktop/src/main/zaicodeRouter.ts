import { shell } from "electron";
import { keepZaicodeProcessAfterQuit } from "@zcode/shared/zaicode-owned-processes";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { zaicodeRouterBaseUrl, zaicodeRouterCliToken, zaicodeRouterDataDir } from "./zaicodeRouterTransport.js";
import { managedSuiteFromEnv } from "@zcode/shared/node";
import { readZaicodeRouterExtraUpdateScript, startZaicodeRouterHost } from "./zaicodeRouterHost.js";
import {
  describeMissingZaicodeRouterExtraUpdateScript,
  resolveZaicodeRouterExtraUpdateScript,
} from "./zaicodeRouterExtraUpdate.js";

export { callZaicodeRouter } from "./zaicodeRouterTransport.js";

/**
 * 9router_extra's upgrade script for this machine. Its location is operator
 * configuration, not a product constant: a hardcoded value here shipped one
 * developer's checkout in every installer. Unset means the button is absent,
 * not broken -- the settings page offers to choose the script.
 */
function extraUpdateSources() {
  return {
    envValue: process.env.ZAICODE_ROUTER_EXTRA_UPDATE,
    configured: readZaicodeRouterExtraUpdateScript(),
    exists: existsSync,
  };
}

function extraUpdateScript(): string | null {
  return resolveZaicodeRouterExtraUpdateScript(extraUpdateSources());
}

/**
 * ZAICODE Router, main-process half: talks to the operator's local 9router
 * with 9router's own CLI credential (sha256 of the machine id, the CLI salt
 * and the per-install secret, the value 9router's CLI sends as
 * `x-9r-cli-token`), only for the allow-listed calls in @zcode/shared. The
 * token is computed here and never crosses into the renderer.
 */

export interface ZaicodeRouterInfo {
  url: string;
  dataDir: string;
  installed: boolean;
  credential: boolean;
  extraUpdateScript: string | null;
}

export function getZaicodeRouterInfo(): ZaicodeRouterInfo {
  const dataDir = zaicodeRouterDataDir();
  const script = extraUpdateScript();
  return {
    url: zaicodeRouterBaseUrl(),
    dataDir,
    installed: existsSync(dataDir),
    credential: zaicodeRouterCliToken() !== null,
    extraUpdateScript: script,
  };
}

/** Starts 9router in tray mode (`9router -t --skip-update`), the way 9router_extra's update does. */
export async function startZaicodeRouter(): Promise<{ ok: boolean; message: string }> {
  try {
    if (managedSuiteFromEnv()) {
      const status = await startZaicodeRouterHost();
      return { ok: status.running, message: status.running ? "Router ready." : status.lastError ?? "Router unavailable." };
    }
    const child = keepZaicodeProcessAfterQuit(
      spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "9router -t --skip-update"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }),
    );
    child.unref();
    return { ok: true, message: "Starting 9router (tray)…" };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function openZaicodeRouterDashboard(page: string): Promise<{ ok: boolean; message: string }> {
  if (managedSuiteFromEnv() && !(await startZaicodeRouterHost()).running) {
    return { ok: false, message: "The private router is unavailable." };
  }
  const safe = /^[a-z0-9/-]{0,60}$/.test(page) ? page : "";
  await shell.openExternal(`${zaicodeRouterBaseUrl()}/dashboard${safe ? `/${safe}` : ""}`);
  return { ok: true, message: "Opened the 9router dashboard" };
}

/**
 * 9router_extra's own upgrade (stop, safety backup, install the patched
 * package, restore state, relaunch) in a visible console, so the operator
 * sees every step and its verdict. ZAICODE adds nothing to it.
 */
export function runZaicodeRouterExtraUpdate(): { ok: boolean; message: string } {
  const script = extraUpdateScript();
  if (!script) {
    return { ok: false, message: describeMissingZaicodeRouterExtraUpdateScript(extraUpdateSources()) };
  }
  try {
    const child = keepZaicodeProcessAfterQuit(
      spawn("powershell.exe", ["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-File", script], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      }),
    );
    child.unref();
    return { ok: true, message: "9router_extra update started in its own window" };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
