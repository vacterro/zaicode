/* oxlint-disable eslint(max-lines) -- Managed OTA controller, developer Git update controller, Doctor runner, and sanitized diagnostics export share one exclusive state machine. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ZAICODE_UPDATE_COMPONENTS,
  mergeZaicodeUpdateComponents,
  normalizeZaicodeUpdateAuto,
  parseZaicodeUpdateReport,
  zaicodeUpdatesDue,
  type ZaicodeDiagnosticsExportResult,
  type ZaicodeDoctorCheckResult,
  type ZaicodeDoctorReport,
  type ZaicodeManagedSuitePhase,
  type ZaicodeManagedSuiteUpdateInfo,
  type ZaicodeUpdateComponent,
  type ZaicodeUpdateComponentId,
  type ZaicodeUpdateStatus,
  type ZaicodeUpdatesState,
} from "@zcode/shared";
import {
  buildManagedSuiteComponentsList,
  compareSemver,
  confirmManagedActivationReady,
  downloadVerifiedSuiteArchive,
  fetchSignedSuiteFeed,
  hasVerifiedRollbackArchive,
  readInstalledSuiteIdentity,
  readManagedSuiteMarkers,
  resolveReleaseFeedConfig,
  type FeedCheckOutcome,
  type InstalledSuiteIdentity,
  type ReleaseFeedConfig,
  type SignedSuiteFeedManifest,
} from "./zaicodeManagedOta.js";

/**
 * ZAICODE updates, the part without electron (T-134 / T-837):
 * - Developer/source workspaces run install\Update-ZAICODE.ps1 per-component Git updates.
 * - Consumer MANAGED_INSTALL suites use signed OTA release feeds (Ed25519 + SHA-256 +
 *   monotonic generation + resumable downloads + safe next-restart staging/activation +
 *   automatic or deliberate rollback), never Git branch updates or consumer source builds.
 */

export const ZAICODE_UPDATE_SCRIPT = join("install", "Update-ZAICODE.ps1");
export const ZAICODE_DOCTOR_SCRIPT = join("install", "ZAICODE-Doctor.ps1");
const STATE_FILE = join("install", "install-state.json");
const OWNERSHIP_FILE = join("install", "ownership.json");
const PAYLOAD_META_FILE = join("install", "payload-meta.json");
const CHECK_TIMEOUT_MS = 3 * 60 * 1000;
const STAGE_TIMEOUT_MS = 10 * 60 * 1000;
const DOCTOR_TIMEOUT_MS = 10 * 60 * 1000;
/** A new developer app build takes minutes; dependencies may be reinstalled first. */
const UPDATE_TIMEOUT_MS = 60 * 60 * 1000;

/** The folder holding install\Update-ZAICODE.ps1: the launcher says so, else it is found above the app. */
export function resolveZaicodeInstallRoot(input: { env: NodeJS.ProcessEnv; execPath: string; appPath?: string; exists?: (path: string) => boolean }): string | null {
  const exists = input.exists ?? existsSync;
  const has = (dir: string) => exists(join(dir, ZAICODE_UPDATE_SCRIPT));
  const fromEnv = input.env.ZAICODE_INSTALL_ROOT?.trim();
  if (fromEnv && has(fromEnv)) return fromEnv;
  for (const start of [input.execPath, input.appPath].filter((value): value is string => Boolean(value))) {
    let dir = dirname(start);
    for (let depth = 0; depth < 10; depth++) {
      if (has(dir)) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export function isZaicodeManagedInstall(root: string | null, exists: (path: string) => boolean = existsSync): boolean {
  return Boolean(root && (exists(join(root, STATE_FILE)) || exists(join(root, OWNERSHIP_FILE))));
}

/** True when this installation is a verified offline consumer suite (MANAGED_INSTALL), never updated from Git branches. */
export function isZaicodeManagedSuite(
  root: string | null,
  exists: (path: string) => boolean = existsSync,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): boolean {
  if (!root) return false;
  if (exists(join(root, PAYLOAD_META_FILE))) return true;
  const statePath = join(root, STATE_FILE);
  if (!exists(statePath)) return false;
  try {
    const parsed = JSON.parse(read(statePath).replace(/^\uFEFF/, "")) as { policy?: unknown };
    return parsed?.policy === "MANAGED_INSTALL";
  } catch {
    return false;
  }
}

function mapManagedPhaseToComponentStatus(phase: ZaicodeManagedSuitePhase): ZaicodeUpdateStatus {
  switch (phase) {
    case "available":
    case "downloading":
    case "verifying":
    case "ready-to-activate":
    case "activation-pending":
      return "available";
    case "updated":
    case "rollback-completed":
      return "updated";
    case "offline":
    case "service-unavailable":
      return "offline";
    case "failed":
      return "failed";
    case "current":
    case "checking":
    case "not-checked":
    default:
      return "current";
  }
}

/** Projects verified suite metadata + OTA phase into the shared component list without touching Git. */
export function readManagedSuiteUpdateComponents(
  root: string,
  options: {
    phase?: ZaicodeManagedSuitePhase;
    detail?: string | null;
    available?: SignedSuiteFeedManifest | null;
  } = {},
): { components: ZaicodeUpdateComponent[]; installed: InstalledSuiteIdentity | null; error: string | null } {
  const installed = readInstalledSuiteIdentity(root);
  if (!installed) {
    return {
      components: [],
      installed: null,
      error: "Verified suite manifest could not be read. Run Repair ZAICODE or reinstall from a verified suite.",
    };
  }
  const phase = options.phase ?? "not-checked";
  const status = mapManagedPhaseToComponentStatus(phase);
  const available = options.available ?? null;
  const detail =
    options.detail ??
    (phase === "not-checked"
      ? "Check not yet performed against signed release feed."
      : installed.releaseId
        ? `Installed suite ${installed.version} (gen ${installed.generation}, ${installed.releaseId.slice(0, 28)}).`
        : `Installed suite ${installed.version}.`);
  const commit = (key: string): string | null => installed.commits[key] ?? null;
  const compVersion = (key: string, fallback: string): string => installed.components[key]?.version ?? fallback;
  const subjects = available?.notes?.slice(0, 8) ?? [];
  const entries: ZaicodeUpdateComponent[] = [
    {
      id: "workspace",
      title: "ZAICODE suite (launcher, runtimes, installer)",
      dir: root,
      branch: available?.channel ?? "stable",
      version: installed.version,
      head: commit("workspace"),
      remote: available?.releaseId ?? commit("workspace"),
      behind: phase === "available" ? 1 : 0,
      ahead: 0,
      dirty: false,
      status,
      detail,
      subjects,
    },
    {
      id: "app",
      title: "ZAICODE app + SAIFREN router",
      dir: join(root, "zcode"),
      branch: available?.channel ?? "stable",
      version: compVersion("zaicode", installed.version),
      head: commit("zcode"),
      remote: available?.components.zaicode.version ?? commit("zcode"),
      behind: phase === "available" ? 1 : 0,
      ahead: 0,
      dirty: false,
      status,
      detail,
      subjects: [],
    },
    {
      id: "saipen",
      title: "SAIPEN",
      dir: join(root, "tools", "saipen0"),
      branch: available?.channel ?? "stable",
      version: compVersion("saipen", "unknown"),
      head: commit("saipen"),
      remote: available?.components.saipen.version ?? commit("saipen"),
      behind: phase === "available" ? 1 : 0,
      ahead: 0,
      dirty: false,
      status,
      detail,
      subjects: [],
    },
    {
      id: "saimail",
      title: "SAIMAIL",
      dir: join(root, "saimail"),
      branch: available?.channel ?? "stable",
      version: compVersion("saimail", "unknown"),
      head: commit("saimail"),
      remote: available?.components.saimail.version ?? commit("saimail"),
      behind: phase === "available" ? 1 : 0,
      ahead: 0,
      dirty: false,
      status,
      detail,
      subjects: [],
    },
  ];
  return { components: entries, installed, error: null };
}

export interface ZaicodeScriptResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type ZaicodeScriptRunner = (script: string, args: readonly string[], options: { cwd: string; timeoutMs: number }) => Promise<ZaicodeScriptResult>;

/** Windows PowerShell 5.1 (the one every Windows has) runs the script; a run past its time is stopped with its whole tree. */
export const zaicodePowershellRunner: ZaicodeScriptRunner = (script, args, options) =>
  new Promise((resolve) => {
    const system = process.env.SystemRoot ?? "C:\\Windows";
    const powershell = join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args], {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    const timer = setTimeout(() => {
      if (child.pid) spawn(join(system, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

interface StoredUpdates {
  auto?: unknown;
  autoExplicit?: unknown;
  lastCheckAt?: unknown;
  lastUpdateAt?: unknown;
  components?: unknown;
}

function parseAutoExplicit(raw: unknown): Partial<Record<ZaicodeUpdateComponentId, boolean>> {
  const out: Partial<Record<ZaicodeUpdateComponentId, boolean>> = {};
  if (!raw || typeof raw !== "object") return out;
  const value = raw as Record<string, unknown>;
  for (const id of ZAICODE_UPDATE_COMPONENTS) {
    if (typeof value[id] === "boolean") out[id] = value[id] as boolean;
  }
  return out;
}

function resolveInitialAuto(
  stored: StoredUpdates,
  managed: boolean,
): { auto: ZaicodeUpdatesState["auto"]; autoExplicit: Partial<Record<ZaicodeUpdateComponentId, boolean>> } {
  const autoExplicit = parseAutoExplicit(stored.autoExplicit);
  if (stored.autoExplicit && typeof stored.autoExplicit === "object") {
    return {
      auto: normalizeZaicodeUpdateAuto(autoExplicit, managed),
      autoExplicit,
    };
  }
  const normalized = normalizeZaicodeUpdateAuto(stored.auto, managed);
  if (managed && ZAICODE_UPDATE_COMPONENTS.every((id) => normalized[id] === false)) {
    return {
      auto: normalizeZaicodeUpdateAuto(undefined, true),
      autoExplicit: {},
    };
  }
  return { auto: normalized, autoExplicit: {} };
}

export interface ZaicodeUpdatesControllerOptions {
  root: string | null;
  managed: boolean;
  /** True for consumer MANAGED_INSTALL suites: uses signed OTA feeds instead of Git branch updates. */
  managedSuite?: boolean;
  runner: ZaicodeScriptRunner;
  /** userData\zaicode-updates.json */
  storePath: string;
  env?: NodeJS.ProcessEnv;
  fetchFeed?: (config: ReleaseFeedConfig) => Promise<FeedCheckOutcome>;
  downloadArchive?: typeof downloadVerifiedSuiteArchive;
  now?: () => number;
  onChange?: (state: ZaicodeUpdatesState) => void;
  log?: (message: string) => void;
}

function parseJsonTail(raw: string): Record<string, unknown> | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith("{") && !line.startsWith("[")) continue;
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      // continue scanning
    }
  }
  try {
    return JSON.parse(raw.trim()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class ZaicodeUpdatesController {
  private current: ZaicodeUpdatesState;
  private readonly options: ZaicodeUpdatesControllerOptions;
  private autoExplicit: Partial<Record<ZaicodeUpdateComponentId, boolean>>;
  private running: Promise<ZaicodeUpdatesState> | null = null;
  private verifiedManifest: SignedSuiteFeedManifest | null = null;

  constructor(options: ZaicodeUpdatesControllerOptions) {
    this.options = options;
    const stored = this.read();
    const initial = resolveInitialAuto(stored, options.managed);
    this.autoExplicit = initial.autoExplicit;

    if (options.managedSuite && options.root) {
      confirmManagedActivationReady(options.root);
      const snapshot = this.buildManagedSnapshot(options.root);
      this.current = {
        installRoot: options.root,
        managed: options.managed,
        busy: null,
        busyComponents: [],
        lastCheckAt: typeof stored.lastCheckAt === "number" ? stored.lastCheckAt : null,
        lastUpdateAt: typeof stored.lastUpdateAt === "number" ? stored.lastUpdateAt : null,
        components: snapshot.components,
        auto: initial.auto,
        error: snapshot.error,
        log: null,
        managedSuite: snapshot.managedSuite,
      };
      return;
    }

    const components = Array.isArray(stored.components)
      ? (parseZaicodeUpdateReport(JSON.stringify({ components: stored.components }))?.components ?? [])
      : [];
    this.current = {
      installRoot: options.root,
      managed: options.managed,
      busy: null,
      busyComponents: [],
      lastCheckAt: typeof stored.lastCheckAt === "number" ? stored.lastCheckAt : null,
      lastUpdateAt: typeof stored.lastUpdateAt === "number" ? stored.lastUpdateAt : null,
      components,
      auto: initial.auto,
      error: options.root ? null : "This ZAICODE has no install folder with install\\Update-ZAICODE.ps1 (a build without the workspace).",
      log: null,
      managedSuite: null,
    };
  }

  private buildManagedSnapshot(
    root: string,
    override: {
      phase?: ZaicodeManagedSuitePhase;
      detail?: string | null;
      available?: SignedSuiteFeedManifest | null;
      feedUrl?: string | null;
      downloadProgress?: ZaicodeManagedSuiteUpdateInfo["downloadProgress"];
    } = {},
  ): { components: ZaicodeUpdateComponent[]; managedSuite: ZaicodeManagedSuiteUpdateInfo; error: string | null } {
    const markers = readManagedSuiteMarkers(root);
    const feedCfg = resolveReleaseFeedConfig(root, this.options.env ?? process.env);
    const rollback = hasVerifiedRollbackArchive(root);
    const available = override.available !== undefined ? override.available : this.verifiedManifest;

    let phase: ZaicodeManagedSuitePhase = override.phase ?? "not-checked";
    let detail: string | null = override.detail ?? null;
    if (!override.phase) {
      if (markers.pendingUpdate) {
        phase = "ready-to-activate";
        detail = markers.pendingUpdate.isRollback
          ? `Rollback to ${markers.pendingUpdate.version} staged. Restart ZAICODE to activate.`
          : `Verified update ${markers.pendingUpdate.version} (gen ${markers.pendingUpdate.generation}) is staged and ready. Restart ZAICODE to activate.`;
      } else if (markers.activationPending) {
        phase = "activation-pending";
        detail = `Activation pending for ${markers.activationPending.targetVersion} (gen ${markers.activationPending.targetGeneration}).`;
      } else if (markers.lastOutcome?.phase === "updated") {
        phase = "updated";
        detail = markers.lastOutcome.previousVersion
          ? `Updated from ${markers.lastOutcome.previousVersion} to ${markers.lastOutcome.version ?? "latest"}.`
          : `Updated to ${markers.lastOutcome.version ?? "latest"}.`;
      } else if (markers.lastOutcome?.phase === "rollback-completed") {
        phase = "rollback-completed";
        detail = markers.lastOutcome.reason ?? markers.lastOutcome.error ?? "Rolled back to previous verified generation.";
      } else {
        phase = "not-checked";
        detail = "Update check not yet performed.";
      }
    }

    const read = readManagedSuiteUpdateComponents(root, { phase, detail, available });
    const installed = read.installed;
    const managedSuite: ZaicodeManagedSuiteUpdateInfo = {
      phase: read.error ? "failed" : phase,
      installedVersion: installed?.version ?? "unknown",
      installedReleaseId: installed?.releaseId ?? null,
      installedGeneration: installed?.generation ?? 1,
      latestVersion: available?.version ?? markers.pendingUpdate?.version ?? null,
      latestReleaseId: available?.releaseId ?? markers.pendingUpdate?.releaseId ?? null,
      latestGeneration: available?.generation ?? markers.pendingUpdate?.generation ?? null,
      channel: feedCfg.channel,
      feedUrl: override.feedUrl ?? feedCfg.feeds[0] ?? null,
      downloadProgress: override.downloadProgress ?? null,
      canRollback: rollback.available,
      rollbackVersion: rollback.version,
      notes: available?.notes ?? [],
      detail: read.error ?? detail,
      components: buildManagedSuiteComponentsList(installed, available),
    };
    return { components: read.components, managedSuite, error: read.error };
  }

  state(): ZaicodeUpdatesState {
    return {
      ...this.current,
      components: [...this.current.components],
      busyComponents: [...this.current.busyComponents],
      auto: { ...this.current.auto },
      managedSuite: this.current.managedSuite
        ? {
            ...this.current.managedSuite,
            notes: [...this.current.managedSuite.notes],
            components: [...this.current.managedSuite.components],
            downloadProgress: this.current.managedSuite.downloadProgress ? { ...this.current.managedSuite.downloadProgress } : null,
          }
        : null,
    };
  }

  setAuto(component: ZaicodeUpdateComponentId, enabled: boolean): ZaicodeUpdatesState {
    this.autoExplicit = { ...this.autoExplicit, [component]: enabled };
    this.current = { ...this.current, auto: { ...this.current.auto, [component]: enabled } };
    this.save();
    this.emit();
    return this.state();
  }

  /** Checks signed release feed (managed suites) or Git remotes (developer workspaces). */
  check(): Promise<ZaicodeUpdatesState> {
    if (this.options.managedSuite && this.options.root) {
      if (this.running) return this.running;
      this.running = this.checkManagedSuite(this.options.root).finally(() => {
        this.running = null;
      });
      return this.running;
    }
    return this.exclusive("check", [...ZAICODE_UPDATE_COMPONENTS], ["-Check", "-Json"], CHECK_TIMEOUT_MS);
  }

  private async checkManagedSuite(root: string): Promise<ZaicodeUpdatesState> {
    const now = (this.options.now ?? Date.now)();
    const checkingSnap = this.buildManagedSnapshot(root, { phase: "checking", detail: "Checking signed release feed..." });
    this.current = {
      ...this.current,
      busy: "check",
      busyComponents: [...ZAICODE_UPDATE_COMPONENTS],
      components: checkingSnap.components,
      managedSuite: checkingSnap.managedSuite,
      error: null,
    };
    this.emit();

    const installed = readInstalledSuiteIdentity(root);
    if (!installed) {
      const errSnap = this.buildManagedSnapshot(root, { phase: "failed", detail: "Installed suite manifest missing." });
      this.current = {
        ...this.current,
        busy: null,
        busyComponents: [],
        components: errSnap.components,
        managedSuite: errSnap.managedSuite,
        error: errSnap.error,
        lastCheckAt: now,
      };
      this.save();
      this.emit();
      return this.state();
    }

    const config = resolveReleaseFeedConfig(root, this.options.env ?? process.env);
    const fetcher = this.options.fetchFeed ?? fetchSignedSuiteFeed;
    const outcome = await fetcher(config);
    if (!outcome.ok) {
      this.verifiedManifest = null;
      const failSnap = this.buildManagedSnapshot(root, {
        phase: outcome.phase,
        detail: outcome.error,
        available: null,
        feedUrl: outcome.feedUrl,
      });
      this.current = {
        ...this.current,
        busy: null,
        busyComponents: [],
        components: failSnap.components,
        managedSuite: failSnap.managedSuite,
        error: outcome.phase === "failed" ? outcome.error : null,
        lastCheckAt: now,
      };
      this.save();
      this.emit();
      return this.state();
    }

    const candidate = outcome.manifest;
    // Anti-downgrade enforcement (monotonic generation + semver).
    if (candidate.generation < installed.generation || compareSemver(candidate.version, installed.version) < 0) {
      this.verifiedManifest = null;
      const err = `Anti-downgrade refused release ${candidate.version} (gen ${candidate.generation}) against installed ${installed.version} (gen ${installed.generation}).`;
      const failSnap = this.buildManagedSnapshot(root, { phase: "failed", detail: err, available: null, feedUrl: outcome.feedUrl });
      this.current = {
        ...this.current,
        busy: null,
        busyComponents: [],
        components: failSnap.components,
        managedSuite: failSnap.managedSuite,
        error: err,
        lastCheckAt: now,
      };
      this.save();
      this.emit();
      return this.state();
    }

    const markers = readManagedSuiteMarkers(root);
    const isNewer =
      candidate.generation > installed.generation ||
      compareSemver(candidate.version, installed.version) > 0 ||
      (installed.releaseId !== null && candidate.releaseId !== installed.releaseId && candidate.generation >= installed.generation);

    this.verifiedManifest = candidate;
    let nextPhase: ZaicodeManagedSuitePhase;
    let detail: string;
    if (!isNewer) {
      nextPhase = "current";
      detail = `Installed ${installed.version} (gen ${installed.generation}) matches latest verified release.`;
    } else if (markers.pendingUpdate && markers.pendingUpdate.releaseId === candidate.releaseId) {
      nextPhase = "ready-to-activate";
      detail = `Verified update ${candidate.version} (gen ${candidate.generation}) is staged. Restart ZAICODE to activate.`;
    } else {
      nextPhase = "available";
      detail = `Signed update ${candidate.version} (gen ${candidate.generation}) is available from verified release feed.`;
    }

    const snap = this.buildManagedSnapshot(root, { phase: nextPhase, detail, available: candidate, feedUrl: outcome.feedUrl });
    this.current = {
      ...this.current,
      busy: null,
      busyComponents: [],
      components: snap.components,
      managedSuite: snap.managedSuite,
      error: null,
      lastCheckAt: now,
    };
    this.save();
    this.emit();
    return this.state();
  }

  /** Downloads, verifies, and stages a signed suite update (managed) or runs component Git updates (dev). */
  apply(components: readonly ZaicodeUpdateComponentId[]): Promise<ZaicodeUpdatesState> {
    if (this.options.managedSuite && this.options.root) {
      if (this.running) return this.running;
      this.running = this.applyManagedSuite(this.options.root).finally(() => {
        this.running = null;
      });
      return this.running;
    }
    const wanted = components.length > 0 ? [...new Set(components)] : this.current.components.filter((entry) => entry.status === "available").map((entry) => entry.id);
    if (wanted.length === 0) return this.check();
    return this.exclusive("update", wanted, ["-Json", "-Component", wanted.join(",")], UPDATE_TIMEOUT_MS);
  }

  private async applyManagedSuite(root: string): Promise<ZaicodeUpdatesState> {
    if (!this.verifiedManifest) {
      await this.checkManagedSuite(root);
    }
    const candidate = this.verifiedManifest;
    const phaseNow = this.current.managedSuite?.phase;
    if (!candidate || (phaseNow !== "available" && phaseNow !== "ready-to-activate")) {
      // Never claim Apply succeeded when no verified update is available.
      return this.state();
    }
    if (phaseNow === "ready-to-activate") {
      return this.state();
    }

    const config = resolveReleaseFeedConfig(root, this.options.env ?? process.env);
    const downloader = this.options.downloadArchive ?? downloadVerifiedSuiteArchive;
    const dlSnap = this.buildManagedSnapshot(root, {
      phase: "downloading",
      detail: `Downloading verified suite ${candidate.version}...`,
      available: candidate,
      downloadProgress: { downloadedBytes: 0, totalBytes: candidate.suite.size, percent: 0, resumed: false },
    });
    this.current = {
      ...this.current,
      busy: "update",
      busyComponents: [...ZAICODE_UPDATE_COMPONENTS],
      components: dlSnap.components,
      managedSuite: dlSnap.managedSuite,
      error: null,
    };
    this.emit();

    let lastEmittedPercent = -1;
    const downloaded = await downloader({
      root,
      manifest: candidate,
      channel: config.channel,
      onProgress: (progress) => {
        const pct = progress.percent ?? 0;
        if (pct === lastEmittedPercent && pct < 100) return;
        lastEmittedPercent = pct;
        const pSnap = this.buildManagedSnapshot(root, {
          phase: "downloading",
          detail: progress.resumed
            ? `Resuming download ${candidate.version} (${pct}%)...`
            : `Downloading ${candidate.version} (${pct}%)...`,
          available: candidate,
          downloadProgress: progress,
        });
        this.current = { ...this.current, managedSuite: pSnap.managedSuite };
        this.emit();
      },
    });

    if (!downloaded.ok) {
      const failSnap = this.buildManagedSnapshot(root, {
        phase: downloaded.phase,
        detail: downloaded.error,
        available: candidate,
      });
      this.current = {
        ...this.current,
        busy: null,
        busyComponents: [],
        components: failSnap.components,
        managedSuite: failSnap.managedSuite,
        error: downloaded.error,
      };
      this.save();
      this.emit();
      return this.state();
    }

    const verifySnap = this.buildManagedSnapshot(root, {
      phase: "verifying",
      detail: `Verifying suite manifest and staging ${candidate.version}...`,
      available: candidate,
    });
    this.current = {
      ...this.current,
      components: verifySnap.components,
      managedSuite: verifySnap.managedSuite,
    };
    this.emit();

    const staged = await this.options.runner(
      join(root, ZAICODE_UPDATE_SCRIPT),
      ["-StagePayload", "-PayloadZip", downloaded.zipPath, "-PayloadSha256", downloaded.sha256, "-Json"],
      { cwd: root, timeoutMs: STAGE_TIMEOUT_MS },
    );
    const parsed = parseJsonTail(staged.stdout);
    const now = (this.options.now ?? Date.now)();
    if (staged.code !== 0 || parsed?.ok !== true) {
      const errText =
        (typeof parsed?.error === "string" && parsed.error) ||
        staged.stderr.trim() ||
        `Suite staging failed (exit ${staged.code ?? "none"}).`;
      const failSnap = this.buildManagedSnapshot(root, { phase: "failed", detail: errText, available: candidate });
      this.current = {
        ...this.current,
        busy: null,
        busyComponents: [],
        components: failSnap.components,
        managedSuite: failSnap.managedSuite,
        error: errText,
      };
      this.save();
      this.emit();
      return this.state();
    }

    const readySnap = this.buildManagedSnapshot(root, {
      phase: "ready-to-activate",
      detail: `Verified update ${candidate.version} (gen ${candidate.generation}) staged. Restart ZAICODE to activate.`,
      available: candidate,
    });
    this.current = {
      ...this.current,
      busy: null,
      busyComponents: [],
      components: readySnap.components,
      managedSuite: readySnap.managedSuite,
      error: null,
      lastUpdateAt: now,
    };
    this.save();
    this.emit();
    return this.state();
  }

  /** Stages a deliberate rollback to the verified previous local generation for next restart. */
  async rollback(): Promise<ZaicodeUpdatesState> {
    if (!this.options.managedSuite || !this.options.root) return this.state();
    if (this.running) return this.running;
    const root = this.options.root;
    this.running = (async () => {
      this.current = { ...this.current, busy: "update", busyComponents: [...ZAICODE_UPDATE_COMPONENTS], error: null };
      this.emit();
      const result = await this.options.runner(join(root, ZAICODE_UPDATE_SCRIPT), ["-StageRollback", "-Json"], {
        cwd: root,
        timeoutMs: STAGE_TIMEOUT_MS,
      });
      const parsed = parseJsonTail(result.stdout);
      if (result.code !== 0 || parsed?.ok !== true) {
        const err = (typeof parsed?.error === "string" && parsed.error) || result.stderr.trim() || "Rollback staging failed.";
        const failSnap = this.buildManagedSnapshot(root, { phase: "failed", detail: err });
        this.current = { ...this.current, busy: null, busyComponents: [], components: failSnap.components, managedSuite: failSnap.managedSuite, error: err };
        this.save();
        this.emit();
        return this.state();
      }
      const snap = this.buildManagedSnapshot(root);
      this.current = { ...this.current, busy: null, busyComponents: [], components: snap.components, managedSuite: snap.managedSuite, error: null };
      this.save();
      this.emit();
      return this.state();
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Runs ZAICODE-Doctor.ps1 (-Repair optional) and returns structured readiness for the UI (§4/§12). */
  async runDoctor(repair: boolean): Promise<ZaicodeDoctorReport> {
    const root = this.options.root;
    if (!root) {
      return {
        ok: false,
        repaired: false,
        installRoot: null,
        summary: "No ZAICODE installation folder found.",
        checks: [],
        logPath: null,
        rawOutput: null,
        error: "ZAICODE installation root is not configured.",
      };
    }
    const args = repair ? ["-Repair", "-Json"] : ["-Json"];
    const result = await this.options.runner(join(root, ZAICODE_DOCTOR_SCRIPT), args, {
      cwd: root,
      timeoutMs: DOCTOR_TIMEOUT_MS,
    });
    const raw = result.stdout.trim();
    const checks: ZaicodeDoctorCheckResult[] = [];
    try {
      const jsonStart = raw.indexOf("[");
      const objStart = raw.indexOf("{");
      const slice =
        jsonStart >= 0 && (objStart < 0 || jsonStart < objStart)
          ? raw.slice(jsonStart)
          : objStart >= 0
            ? raw.slice(objStart)
            : "";
      if (slice) {
        const parsed = JSON.parse(slice) as unknown;
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const r = row as Record<string, unknown>;
          if (typeof r.Id !== "string") continue;
          const status = r.Status === "OK" || r.Status === "FIXED" || r.Status === "WARN" || r.Status === "INFO" || r.Status === "FAIL" ? r.Status : "FAIL";
          checks.push({
            id: r.Id,
            title: typeof r.Title === "string" ? r.Title : r.Id,
            status,
            problem: typeof r.Problem === "string" && r.Problem ? r.Problem : null,
            error: typeof r.Error === "string" && r.Error ? r.Error : null,
            seconds: typeof r.Seconds === "number" ? r.Seconds : 0,
          });
        }
      }
    } catch {
      // Keep raw output for advanced details.
    }
    const failed = checks.filter((c) => c.status === "FAIL");
    const fixed = checks.filter((c) => c.status === "FIXED");
    const ok = result.code === 0 && failed.length === 0;
    const summary = ok
      ? fixed.length > 0
        ? `Repaired ${fixed.length} component(s). ZAICODE is ready.`
        : `All ${checks.length} installation checks passed.`
      : failed.length > 0
        ? `${failed.length} component(s) need attention: ${failed.map((f) => f.title).join(", ")}.`
        : result.stderr.trim() || `Doctor exited with code ${result.code ?? "unknown"}.`;
    return {
      ok,
      repaired: fixed.length > 0,
      installRoot: root,
      summary,
      checks,
      logPath: null,
      rawOutput: `${result.stdout}\n${result.stderr}`.trim().slice(-8000) || null,
      error: ok ? null : summary,
    };
  }

  /** Exports sanitized diagnostics (`zaicode-diagnostic/1`) to userData\diagnostics. */
  async exportDiagnostics(outputDir: string): Promise<ZaicodeDiagnosticsExportResult> {
    const root = this.options.root;
    if (!root) {
      return { ok: false, path: null, schema: null, error: "No ZAICODE installation folder found." };
    }
    mkdirSync(outputDir, { recursive: true });
    const stamp = new Date((this.options.now ?? Date.now)()).toISOString().replace(/[:.]/g, "-");
    const outPath = join(outputDir, `zaicode-diagnostics-${stamp}.json`);
    const result = await this.options.runner(
      join(root, ZAICODE_DOCTOR_SCRIPT),
      ["-DiagnosticOut", outPath, "-Json"],
      { cwd: root, timeoutMs: DOCTOR_TIMEOUT_MS },
    );
    if (existsSync(outPath)) {
      return { ok: true, path: outPath, schema: "zaicode-diagnostic/1", error: null };
    }
    return {
      ok: false,
      path: null,
      schema: null,
      error: result.stderr.trim() || `Diagnostics export failed (exit ${result.code ?? "unknown"}).`,
    };
  }

  /** The schedule's turn: lightweight signed check, then stage automatically if auto-update is ON. */
  async tick(): Promise<{ checked: boolean; updated: ZaicodeUpdateComponentId[] }> {
    if (!this.options.root || this.current.busy) return { checked: false, updated: [] };
    if (this.options.managedSuite) {
      await this.check();
      const autoEnabled = Object.values(this.current.auto).some(Boolean);
      if (autoEnabled && this.current.managedSuite?.phase === "available") {
        this.options.log?.(`staging verified managed suite update ${this.current.managedSuite.latestVersion ?? ""}`);
        await this.apply([...ZAICODE_UPDATE_COMPONENTS]);
        if (this.current.managedSuite?.phase === "ready-to-activate") {
          return { checked: true, updated: ["workspace", "app", "saipen", "saimail"] };
        }
      }
      return { checked: true, updated: [] };
    }
    await this.check();
    const due = zaicodeUpdatesDue(this.current.auto, this.current.components);
    if (due.length === 0) return { checked: true, updated: [] };
    this.options.log?.(`updating by itself: ${due.join(", ")}`);
    await this.apply(due);
    return { checked: true, updated: due.filter((id) => this.current.components.find((entry) => entry.id === id)?.status === "updated") };
  }

  private exclusive(kind: "check" | "update", components: ZaicodeUpdateComponentId[], args: string[], timeoutMs: number): Promise<ZaicodeUpdatesState> {
    if (this.running) return this.running;
    const root = this.options.root;
    if (!root) return Promise.resolve(this.state());
    this.current = { ...this.current, busy: kind, busyComponents: components, error: null };
    this.emit();
    this.running = this.options
      .runner(join(root, ZAICODE_UPDATE_SCRIPT), args, { cwd: root, timeoutMs })
      .then((result) => this.finish(kind, result))
      .catch((error: unknown) => this.finish(kind, { code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private finish(kind: "check" | "update", result: ZaicodeScriptResult): ZaicodeUpdatesState {
    const report = parseZaicodeUpdateReport(result.stdout);
    const now = (this.options.now ?? Date.now)();
    let components: ZaicodeUpdateComponent[] = this.current.components;
    let error: string | null = null;
    if (report) {
      components = mergeZaicodeUpdateComponents(components, report.components);
    } else {
      const tail = `${result.stderr}\n${result.stdout}`.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 400);
      error = `Update-ZAICODE.ps1 gave no report (exit ${result.code ?? "none"})${tail ? `: ${tail}` : ""}`;
      this.options.log?.(error);
    }
    this.current = {
      ...this.current,
      busy: null,
      busyComponents: [],
      components,
      error,
      log: report?.log ?? this.current.log,
      lastCheckAt: now,
      lastUpdateAt: kind === "update" ? now : this.current.lastUpdateAt,
    };
    this.save();
    this.emit();
    return this.state();
  }

  private read(): StoredUpdates {
    try {
      return existsSync(this.options.storePath) ? (JSON.parse(readFileSync(this.options.storePath, "utf8")) as StoredUpdates) : {};
    } catch {
      return {};
    }
  }

  private save(): void {
    try {
      const { auto, lastCheckAt, lastUpdateAt, components } = this.current;
      writeFileSync(
        this.options.storePath,
        JSON.stringify({ auto, autoExplicit: this.autoExplicit, lastCheckAt, lastUpdateAt, components }, null, 2),
      );
    } catch (error) {
      this.options.log?.(`updates state not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private emit(): void {
    this.options.onChange?.(this.state());
  }
}
