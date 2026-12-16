#!/usr/bin/env node
/**
 * SAIHANDOFF XIII §1 — mandatory live baseline collector.
 *
 * Read-only. Never starts, stops or reconfigures the operator's ZAICODE.
 * Emits privacy-safe facts (no credentials, no message bodies):
 *   - installed launcher / live executable and build-meta
 *   - ZAICODE process / resource baseline
 *   - effective A3/Reviewer settings and persisted Director campaigns
 *   - task/job/agent counts and the four experiment projects' SAIPEN state
 *
 * Usage:
 *   node packages/desktop/scripts/zaicode-director-live-baseline.cjs \
 *     [--workspace <path>] [--out <file>]
 */
"use strict";

const { existsSync, readFileSync, readdirSync, statSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { execFileSync } = require("node:child_process");
const { homedir } = require("node:os");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--workspace" || key === "--out" || key === "--home") out[key.slice(2)] = argv[++i];
  }
  return out;
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function gitInfo(path) {
  try {
    const head = execFileSync("git", ["-C", path, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    }).trim();
    const branch = execFileSync("git", ["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    }).trim();
    let dirtyPaths = null;
    try {
      const status = execFileSync("git", ["-C", path, "status", "--porcelain"], {
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
      });
      dirtyPaths = status.split(/\r?\n/).filter(Boolean).length;
    } catch {
      dirtyPaths = null;
    }
    return { head, branch, dirtyPaths };
  } catch {
    return null;
  }
}

function saipenState(projectPath) {
  const state = readText(join(projectPath, ".saipen", "STATE.md"));
  if (!state) return null;
  const fields = {};
  for (const line of state.split(/\r?\n/)) {
    const match = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return {
    phase: fields.phase ?? null,
    task: fields.task ?? null,
    next_action: fields.next_action ?? null,
    blocker: fields.blocker ?? null,
    execution_intent: fields.execution_intent ?? null,
    continuation_authority: fields.continuation_authority ?? null,
    updated: fields.updated ?? null,
  };
}

function windowsProcesses() {
  if (process.platform !== "win32") return null;
  try {
    const script =
      "$p=Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ZAICODE.exe' }; " +
      "$os=Get-CimInstance Win32_OperatingSystem; $cs=Get-CimInstance Win32_ComputerSystem; " +
      "$out=@{count=$p.Count; ramTotalMb=[math]::Round($cs.TotalPhysicalMemory/1MB); " +
      "ramFreeMb=[math]::Round($os.FreePhysicalMemory/1KB); processes=(Get-Process).Count; " +
      "logicalCpus=$cs.NumberOfLogicalProcessors; top=@($p | Select-Object -First 8 | ForEach-Object { " +
      "$proc=Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; " +
      "@{pid=$_.ProcessId; parent=$_.ParentProcessId; started=(Get-Date $_.CreationDate -Format o); " +
      "workingSetMb=[math]::Round($proc.WorkingSet64/1MB,1)} })}; $out | ConvertTo-Json -Depth 4";
    const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    return JSON.parse(raw);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function campaignSummaries(root) {
  if (!existsSync(root)) return [];
  const out = [];
  for (const entry of readdirSync(root)) {
    const file = join(root, entry, "campaign.json");
    if (!existsSync(file)) continue;
    const campaign = readJson(file);
    if (!campaign) continue;
    out.push({
      autopilotId: campaign.autopilotId ?? entry,
      state: campaign.state ?? null,
      mode: campaign.mode ?? null,
      directorEnabled: campaign.directorConfig?.enabled === true,
      directorModelId: campaign.directorConfig?.modelId ?? null,
      concurrencyMode: campaign.directorConfig?.budgets?.concurrencyMode ?? null,
      maxConcurrency: campaign.directorConfig?.budgets?.maxConcurrency ?? null,
      updatedAt: campaign.updatedAt ?? null,
      stop: campaign.stop ?? null,
      projects: (campaign.projects ?? []).map((project) => ({
        workspacePath: project.workspacePath ?? null,
        state: project.state ?? null,
        iteration: project.iteration ?? 0,
        campaignId: project.campaignId ?? null,
        directorStopReason: project.directorStopReason ?? null,
        watching: campaign.directorConfig?.projects?.find(
          (entry2) => entry2.workspaceKey === project.workspaceKey,
        )?.watching ?? null,
      })),
    });
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const home = args.home || homedir();
  const appData = join(process.env.APPDATA || join(home, "AppData", "Roaming"), "ZAICODE");
  const workspace = resolve(
    args.workspace || join(__dirname, "..", "..", "..", "..", ".."),
  );
  const liveDir = join(workspace, "zcode", "packages", "desktop", "dist", "win-unpacked");
  const stagedDir = join(workspace, "zcode", "packages", "desktop", "dist-next", "win-unpacked");
  const settings = readJson(join(home, ".zaicode", "v2", "zaicode-audits", "settings.json"));
  const campaigns = campaignSummaries(
    join(home, ".zaicode", "v2", "zaicode-audit-autopilots"),
  );
  const projects = [
    join(workspace, "..", "..", "_PY", "_SMART_VAC_MEDIA_COMPRESSOR"),
    join(workspace, "..", "..", "_PY", "_SMART_VAC_CLEANER"),
    join(workspace, "..", "..", "_PY", "_SMART_VAC_DUPLICATE_REMOVER"),
    join(workspace, "..", "..", "_MISC", "_BZ_ODF_SHAMAN"),
  ].map((path) => ({
    path: resolve(path),
    exists: existsSync(resolve(path)),
    git: gitInfo(resolve(path)),
    saipen: saipenState(resolve(path)),
  }));
  const dbPath = join(home, ".zaicode", "v2", "tasks-index.sqlite");
  let ledger = null;
  if (existsSync(dbPath)) {
    ledger = {
      path: dbPath,
      bytes: statSync(dbPath).size,
      note: "query with sqlite3 read-only for task/job/agent counts (see SCOUT.md)",
    };
  }
  const report = {
    schema: "zaicode-live-baseline/1",
    capturedAt: new Date().toISOString(),
    workspace,
    workspaceGit: gitInfo(workspace),
    installed: {
      launcher: join(workspace, "ZAICODE.exe"),
      liveExe: join(liveDir, "ZAICODE.exe"),
      liveBuildMeta: readJson(join(liveDir, "resources", "build-meta.json")),
      liveBootReceipt: readJson(join(workspace, "zcode", "packages", "desktop", "dist", "boot-receipt.json")),
      stagedExe: join(stagedDir, "ZAICODE.exe"),
      stagedBuildMeta: readJson(join(stagedDir, "resources", "build-meta.json")),
      stagedExists: existsSync(join(stagedDir, "ZAICODE.exe")),
    },
    processes: windowsProcesses(),
    settings: settings
      ? {
          smartMode: settings.smartMode ?? null,
          autoAudits: settings.autoAudits ?? null,
          reviewerMode: settings.reviewerMode ?? null,
          autoCollect: settings.autoCollect ?? null,
          autoWaves: settings.autoWaves ?? null,
          maxCycles: settings.maxCycles ?? null,
          autoProjects: settings.autoProjects ?? {},
        }
      : null,
    directorCampaigns: campaigns,
    projects,
    ledger,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    writeFileSync(resolve(args.out), json, "utf8");
  } else {
    process.stdout.write(json);
  }
}

if (require.main === module) main();
module.exports = { parseArgs, gitInfo, saipenState, campaignSummaries };
