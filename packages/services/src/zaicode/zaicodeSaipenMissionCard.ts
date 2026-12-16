import { managedSuiteFromEnv, saipenChildEnvironment } from "@zcode/shared/node";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  resolveSaipenHome,
  resolveSaipenLauncher,
  type ZaicodeSaipenOwnershipDeps,
} from "./zaicodeSaipenOwnership.js";
import { saipenStatusStamp } from "./zaicodeSaipenStatusShare.js";
import { projectHasSaipen, projectHasSaipen0 } from "./zaicodeSaipenSwitch.js";
import { readSaipen0MissionSnapshot, type Saipen0MissionDeps } from "./zaicodeSaipen0Mission.js";
import type {
  ReadSaipenMissionOptions,
  SaipenMissionAuthority,
  SaipenMissionAutonomy,
  SaipenMissionCard,
  SaipenMissionRuntimeIdentity,
  SaipenTicketSectionState,
  ZaicodeSaipenMissionSnapshot,
} from "./zaicodeSaipenMissionFormat.js";

export * from "./zaicodeSaipenMissionFormat.js";

export const SAIPEN_MISSION_TIMEOUT_MS = 30_000;
export const SAIPEN_MISSION_SHARE_TTL_MS = 15_000;
export const SAIPEN_MISSION_MAX_OUTPUT_BYTES = 512 * 1024;

export interface ZaicodeSaipenMissionDeps
  extends Pick<ZaicodeSaipenOwnershipDeps, "resolveHome" | "logger" | "now"> {
  resolveLauncher?: (home: string) => string | null;
  runMissionBridge?: (input: {
    pythonPath: string;
    toolsDir: string;
    payload: string;
    projectPath: string;
    timeoutMs: number;
  }) => Promise<string>;
  stamp?: (projectPath: string) => string;
  timeoutMs?: number;
  /** Options for the SAIPEN 0.0.1 (`saipen json`) read used when `.saipen0/` exists. */
  saipen0?: Saipen0MissionDeps;
}

export function resolveSaipenRuntimeFromLauncher(
  launcherPath: string,
  home: string | null,
): SaipenMissionRuntimeIdentity | null {
  const managed = managedSuiteFromEnv();
  const launcherDir = dirname(launcherPath);
  let pythonPath: string | null = null;
  let toolsDir: string | null = null;
  try {
    const content = readFileSync(launcherPath, "utf8");
    const resolveTok = (raw: string): string => {
      const cleaned = raw.trim().replace(/^"(.*)"$/, "$1");
      return /^%~dp0/i.test(cleaned) ? resolve(launcherDir, cleaned.replace(/^%~dp0/i, "")) : resolve(cleaned);
    };
    for (const m of content.matchAll(/"([^"\r\n]+)"/g)) {
      const tok = m[1];
      if (!tok) continue;
      if (!pythonPath && /python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(tok)) {
        const c = resolveTok(tok);
        if (existsSync(c)) pythonPath = c;
      } else if (!toolsDir && /saipen\.py$/i.test(tok)) {
        const c = resolveTok(tok);
        if (existsSync(c)) toolsDir = dirname(c);
      }
    }
  } catch {
    // fall through
  }
  // 托管安装不采用启动脚本中可能过期的绝对路径，也不回退到机器级 Python。
  if (managed) {
    if (!existsSync(managed.python)) return null;
    pythonPath = managed.python;
    toolsDir = join(managed.home, "tools");
  }
  if (!toolsDir && home && existsSync(join(home, "tools", "saipen_engine", "context.py"))) {
    toolsDir = join(home, "tools");
  }
  if (!pythonPath && process.platform === "win32") {
    const bundled = "C:\\ProgramData\\SAI\\SAIPEN\\python\\3.14.10-64\\python.exe";
    if (existsSync(bundled)) pythonPath = bundled;
  }
  if (!pythonPath || !toolsDir || !existsSync(join(toolsDir, "saipen_engine", "context.py"))) return null;
  let protocolVersion: string | null = null;
  try {
    const vf = join(dirname(toolsDir), "VERSION");
    if (existsSync(vf)) protocolVersion = readFileSync(vf, "utf8").trim() || null;
  } catch {
    protocolVersion = null;
  }
  return { pythonPath, toolsDir, launcherPath, protocolVersion };
}

const SAIPEN_MISSION_BRIDGE_PY = `
import json, sys
sys.dont_write_bytecode = True
req = json.loads(sys.stdin.read())
sys.path.insert(0, req["tools_dir"])
from pathlib import Path
from saipen_engine import board as B, context as C, paths as P, state as ST, supervisor as S

root = Path(req["project_root"])
sdir = root / ".saipen"
st_path, bd_path = sdir / "STATE.md", sdir / "BOARD.md"
def sec_kind(s):
    u = str(s or "").upper()
    for k in ("DONE", "DOING", "TODO", "BLOCKED"):
        if k in u: return k
    return "UNKNOWN"
def scope_paths(tobj, tid):
    out = []
    if isinstance(tobj, dict):
        rs = (tobj.get("fields") or {}).get("scope") or tobj.get("scope") or ""
        items = rs if isinstance(rs, (list, tuple)) else str(rs).split(",")
        out.extend(str(p).strip() for p in items if str(p).strip())
    if tid:
        for rel in (sdir / "kitchen" / "release_scope" / f"{tid}.json", sdir / "scopes" / f"{tid}.json"):
            if rel.is_file():
                try:
                    d = json.loads(rel.read_text(encoding="utf-8-sig"))
                    cands = list(d.get("paths") or []) + (list(d["files"].keys()) if isinstance(d.get("files"), dict) else [])
                    for p in cands:
                        sp = str(p).strip()
                        if sp and sp not in out: out.append(sp)
                except Exception: pass
    return out
req_tids = [str(t).strip() for t in (req.get("ticket_ids") or []) if str(t).strip()]
if not st_path.is_file():
    if not bd_path.is_file():
        print(json.dumps({"ok": False, "error": "missing .saipen/STATE.md and .saipen/BOARD.md"})); sys.exit(0)
    bd = B.parse_board(bd_path.read_text(encoding="utf-8-sig"))
    errs = list(bd.get("errors") or [])
    ts = {tid: sec_kind(bd["tickets"][tid].get("section")) for tid in req_tids if not errs and isinstance(bd.get("tickets"), dict) and isinstance(bd["tickets"].get(tid), dict)}
    print(json.dumps({"ok": not errs, "board_only": True, "error": "; ".join(map(str, errs)) if errs else None, "project_identity": None, "ticket_states": ts, "mission_card": None, "autonomy": None, "authority": None})); sys.exit(0)
state, serr = ST.parse_state_or_error(st_path.read_text(encoding="utf-8-sig"))
if serr or not isinstance(state, dict):
    print(json.dumps({"ok": False, "error": f"STATE.md error: {serr}"})); sys.exit(0)
bd = B.parse_board(bd_path.read_text(encoding="utf-8-sig")) if bd_path.is_file() else {"tickets": {}, "errors": ["missing BOARD.md"]}
tickets, berrs = bd.get("tickets") or {}, list(bd.get("errors") or [])
dec = S.decide(root)
obs, asmt = dec.get("observation") or {}, (dec.get("observation") or {}).get("continuation_assessment") or {}
st_task = state.get("task")
if isinstance(st_task, str) and st_task.strip().lower() in ("", "none", "null"): st_task = None
ftid = obs.get("active_work") or obs.get("executable_work") or st_task
rt = tickets.get(ftid) if (isinstance(tickets, dict) and ftid) else None
flds = (rt or {}).get("fields") or {}
dscope = scope_paths(rt, str(ftid or ""))
ewp = [str(p) for p in (req.get("write_paths") or []) if str(p).strip()] or dscope
asc = {str(k): [str(p) for p in v] for k, v in (req.get("active_scopes") or {}).items() if isinstance(v, list)}
tcard = {"id": str(ftid or "none"), "title": str((rt or {}).get("description") or (rt or {}).get("title") or ""), "verify": str(flds.get("verify") or ""), "source_receipts": [s.strip() for s in str(flds.get("source_receipts") or "").split(",") if s.strip()], "scope": dscope, "phase": str(state.get("phase") or "SCOUT")}
card = C.build_mission_card(root, tcard, state, write_paths=ewp, active_scopes=asc, max_guidance_items=int(req.get("max_guidance_items") or 3))
if req.get("owner_id") and ewp:
    card["write_ownership"] = C.detect_scope_conflicts(tcard["id"], ewp, asc, owner_id=str(req["owner_id"]))
tstates = {}
if isinstance(tickets, dict) and not berrs:
    lids = set(req_tids) | ({str(ftid)} if ftid else set()) | set(map(str, (obs.get("workable_work") or [])[:16]))
    for tid in sorted(lids):
        if isinstance(tickets.get(tid), dict): tstates[tid] = sec_kind(tickets[tid].get("section"))
try: pid = P.project_identity(root)
except Exception: pid = None
print(json.dumps({
    "ok": True, "project_identity": pid, "mission_card": card, "ticket_states": tstates,
    "autonomy": {
        "verdict": str(dec.get("verdict") or "UNKNOWN"), "reason": str(dec.get("reason") or ""),
        "may_mutate": bool(dec.get("may_mutate")), "requires_human": bool(dec.get("requires_human")),
        "stop_reason": str(dec.get("stop_reason") or ""), "next_command": str(dec.get("next_command") or ""),
        "classification": obs.get("continuation_classification"), "actionable": bool(obs.get("continuation_actionable")),
        "quiescent": bool(asmt.get("quiescent")), "phase": obs.get("phase") or state.get("phase"),
        "active_work": obs.get("active_work"), "executable_work": obs.get("executable_work"),
        "next_action": obs.get("next_action") or state.get("next_action"),
        "last_event": str(obs.get("last_event") or state.get("last_event") or "") or None,
        "state_blocker": obs.get("state_blocker") or state.get("blocker"),
        "lease_state": obs.get("lease_state"), "lease_generation": obs.get("lease_generation"),
        "workable_work": list(obs.get("workable_work") or []),
        "due_operator_actions": list(obs.get("due_operator_actions") or []),
        "operator_gates": list(obs.get("operator_gates") or []),
        "board_errors": [str(e) for e in (obs.get("board_errors") or berrs)],
        "progress_verdict": obs.get("progress_verdict"),
    },
    "authority": {
        "execution_intent": state.get("execution_intent"), "continuation_authority": state.get("continuation_authority"),
        "authority_source": state.get("authority_source"), "authority_until": state.get("authority_until"),
        "goal_ingress": state.get("goal_ingress"), "saipen_home": state.get("saipen_home"),
    },
}))
`;

function spawnSaipenMissionPython(input: {
  pythonPath: string;
  toolsDir: string;
  payload: string;
  projectPath: string;
  timeoutMs: number;
}): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(input.pythonPath, ["-B", "-c", SAIPEN_MISSION_BRIDGE_PY], {
      cwd: input.projectPath,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...saipenChildEnvironment(), PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (e?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (e) rejectPromise(e);
      else resolvePromise(Buffer.concat(out).toString("utf8"));
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error(`SAIPEN mission-card read timed out after ${input.timeoutMs}ms`));
    }, input.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= SAIPEN_MISSION_MAX_OUTPUT_BYTES) out.push(chunk);
      else {
        try { child.kill(); } catch { /* ignore */ }
        finish(new Error("SAIPEN mission-card output exceeded byte limit"));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { if (err.length < 16) err.push(chunk); });
    child.once("error", finish);
    child.once("close", (code) => {
      if (code !== 0) {
        const msg = Buffer.concat(err).toString("utf8").trim().slice(0, 400);
        finish(new Error(`SAIPEN mission-card bridge exited ${code}${msg ? `: ${msg}` : ""}`));
      } else finish();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input.payload, "utf8");
  });
}

interface MissionCacheEntry {
  running?: { stamp: string; promise: Promise<ZaicodeSaipenMissionSnapshot> };
  success?: { stamp: string; at: number; snapshot: ZaicodeSaipenMissionSnapshot };
}

export class SaipenMissionShare {
  private readonly entries = new Map<string, MissionCacheEntry>();
  constructor(private readonly ttlMs = SAIPEN_MISSION_SHARE_TTL_MS) {}
  clear(): void { this.entries.clear(); }

  async read(
    cacheKey: string,
    stamp: string,
    nowMs: number,
    fresh: boolean,
    loader: () => Promise<ZaicodeSaipenMissionSnapshot>,
  ): Promise<ZaicodeSaipenMissionSnapshot> {
    const entry = this.entries.get(cacheKey) ?? {};
    if (!fresh && entry.running && entry.running.stamp === stamp) return entry.running.promise;
    if (!fresh && entry.success && entry.success.stamp === stamp && nowMs >= entry.success.at && nowMs - entry.success.at < this.ttlMs) {
      return { ...entry.success.snapshot, telemetry: { ...entry.success.snapshot.telemetry, durationMs: 0, cacheHit: true } };
    }
    if (this.entries.size >= 128) {
      for (const [k, item] of this.entries) {
        if (!item.running) { this.entries.delete(k); if (this.entries.size < 128) break; }
      }
    }
    this.entries.set(cacheKey, entry);
    const promise = loader()
      .then((snap) => { if (snap.ok) entry.success = { stamp, at: nowMs, snapshot: snap }; return snap; })
      .finally(() => { if (entry.running?.promise === promise) entry.running = undefined; });
    entry.running = { stamp, promise };
    return promise;
  }
}

const sharedMissionCache = new SaipenMissionShare();
export function clearSaipenMissionShareCache(): void { sharedMissionCache.clear(); }

function optionsFingerprint(options: ReadSaipenMissionOptions): string {
  const scopes = options.activeScopes
    ? Object.fromEntries(Object.entries(options.activeScopes).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]))
    : {};
  return createHash("sha256")
    .update(JSON.stringify({ activeScopes: scopes, writePaths: [...(options.writePaths ?? [])], ownerId: options.ownerId ?? null, ticketIds: [...(options.ticketIds ?? [])].sort(), maxGuidanceItems: options.maxGuidanceItems ?? 3 }))
    .digest("hex")
    .slice(0, 16);
}

function emptyFailure(
  workspacePath: string,
  error: string,
  runtime: SaipenMissionRuntimeIdentity | null,
  durationMs: number,
  payloadBytes = 0,
  projectIdentity: string | null = null,
): ZaicodeSaipenMissionSnapshot {
  return {
    governed: true, ok: false, error, projectIdentity, projectRoot: workspacePath, runtime,
    missionCard: null, autonomy: null, authority: null, ticketStates: {},
    telemetry: { durationMs, payloadBytes, cacheHit: false },
  };
}

export async function readSaipenMissionSnapshot(
  workspacePath: string,
  options: ReadSaipenMissionOptions = {},
  deps: ZaicodeSaipenMissionDeps = {},
): Promise<ZaicodeSaipenMissionSnapshot> {
  const startedMs = Date.now();
  const nowFn = deps.now ?? (() => Date.now());
  // SAIPEN 0.0.1: the project carries its own `.saipen0/` store; the same
  // facts come from ONE `saipen json` document, no Python bridge involved.
  // The two stores are separate folders; a project that has `.saipen0/` is
  // read from 0.x, even when the 8.x folder is still lying beside it.
  if (projectHasSaipen0(workspacePath)) {
    return readSaipen0MissionSnapshot(workspacePath, deps.saipen0, { ownSessions: options.ownSessions });
  }
  if (!projectHasSaipen(workspacePath)) {
    return {
      governed: false, ok: true, projectIdentity: null, projectRoot: workspacePath, runtime: null,
      missionCard: null, autonomy: null, authority: null, ticketStates: {},
      telemetry: { durationMs: 0, payloadBytes: 0, cacheHit: false },
    };
  }
  const home = deps.resolveHome ? await deps.resolveHome(workspacePath) : await resolveSaipenHome(workspacePath);
  const launcher = home
    ? (deps.resolveLauncher ?? resolveSaipenLauncher)(home)
    : process.platform === "win32" && existsSync("C:\\ProgramData\\SAI\\SAIPEN\\bin\\saipen.cmd")
      ? "C:\\ProgramData\\SAI\\SAIPEN\\bin\\saipen.cmd"
      : null;
  if (!launcher) return emptyFailure(workspacePath, `SAIPEN launcher could not be resolved (home=${home ?? "none"})`, null, Date.now() - startedMs);
  const runtime = resolveSaipenRuntimeFromLauncher(launcher, home);
  if (!runtime) return emptyFailure(workspacePath, `SAIPEN Python runtime or saipen_engine.context could not be resolved from ${launcher}`, null, Date.now() - startedMs);

  const stamp = (deps.stamp ?? saipenStatusStamp)(workspacePath);
  const cacheKey = `${runtime.toolsDir}\u0000${resolve(workspacePath)}\u0000${optionsFingerprint(options)}`;
  const load = async (): Promise<ZaicodeSaipenMissionSnapshot> => {
    const reqPayload = JSON.stringify({
      tools_dir: runtime.toolsDir, project_root: workspacePath,
      active_scopes: options.activeScopes ?? {}, write_paths: [...(options.writePaths ?? [])],
      owner_id: options.ownerId ?? null, ticket_ids: [...(options.ticketIds ?? [])],
      max_guidance_items: options.maxGuidanceItems ?? 3,
    });
    const t0 = Date.now();
    let stdout: string;
    try {
      stdout = await (deps.runMissionBridge ?? spawnSaipenMissionPython)({
        pythonPath: runtime.pythonPath, toolsDir: runtime.toolsDir, payload: reqPayload,
        projectPath: workspacePath, timeoutMs: deps.timeoutMs ?? SAIPEN_MISSION_TIMEOUT_MS,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      deps.logger?.warn?.(`ZAICODE Director: SAIPEN mission-card read failed: ${msg}`);
      return emptyFailure(workspacePath, msg, runtime, Date.now() - t0);
    }
    const durationMs = Date.now() - t0;
    const payloadBytes = Buffer.byteLength(stdout, "utf8");
    const s = stdout.indexOf("{");
    const e = stdout.lastIndexOf("}");
    if (s < 0 || e <= s) return emptyFailure(workspacePath, "SAIPEN mission-card bridge returned no JSON object", runtime, durationMs, payloadBytes);
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(stdout.slice(s, e + 1)) as Record<string, unknown>; }
    catch { return emptyFailure(workspacePath, "SAIPEN mission-card bridge returned unparsable JSON", runtime, durationMs, payloadBytes); }
    const pid = typeof parsed.project_identity === "string" ? parsed.project_identity : null;
    if (parsed.ok !== true) return emptyFailure(workspacePath, typeof parsed.error === "string" ? parsed.error : "SAIPEN mission-card read failed", runtime, durationMs, payloadBytes, pid);
    if ((deps.stamp ?? saipenStatusStamp)(workspacePath) !== stamp) return emptyFailure(workspacePath, "SAIPEN state changed concurrently during mission-card read", runtime, durationMs, payloadBytes, pid);
    return {
      governed: true, ok: true, projectIdentity: pid, projectRoot: workspacePath, runtime,
      missionCard: (parsed.mission_card as SaipenMissionCard | null) ?? null,
      autonomy: (parsed.autonomy as SaipenMissionAutonomy | null) ?? null,
      authority: (parsed.authority as SaipenMissionAuthority | null) ?? null,
      ticketStates: (parsed.ticket_states as Record<string, SaipenTicketSectionState>) ?? {},
      telemetry: { durationMs, payloadBytes, cacheHit: false },
    };
  };
  return deps.runMissionBridge ? load() : sharedMissionCache.read(cacheKey, stamp, nowFn(), options.fresh === true, load);
}
