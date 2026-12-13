/* eslint-disable max-lines -- Scheduler autostart engine entry point coordinates admission, dispatch and continuations. */
import { useEffect, useSyncExternalStore } from "react";
import { logger } from "../logger.js";
import { completeNewModelSelection } from "@zcode/provider";
import { notifyZaicode } from "./zaicodeNotifications.js";
import {
  createUuid,
  evaluateZaicodeAutostartJob,
  normalizeZaicodeContinuingJobs,
  resolveWorkspaceKey,
  zaicodeAutostartWatchedEngine,
  zaicodeJobTaskText,
  type ZaicodeAgentDefinition,
  type ZaicodeAutostartDecision,
  type ZaicodeContinuingJob as ZaicodeAutostartJob,
  type ZaicodeScheduledRun,
} from "@zcode/shared";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";
import { projectNameOf, readZaicodeEnginesState } from "./zaicodeEngines.js";
import { launchZaicodeWorker, onZaicodeWorkerCancelled } from "./zaicodeWorkers.js";
import { playZaicodeSound } from "./zaicodeSoundBus.js";
import {
  readZaicodeKnownProjects,
  zaicodeScheduleTargets,
  type ZaicodeKnownProject,
} from "./zaicodeScheduler.js";
import { useZaicodeSidebarPrefs } from "./zaicodeSidebarPrefs.js";
import { beginZaicodeContinuation, recordZaicodeContinuationWorkerCapacity, recordZaicodeContinuationWorkerLimit, tickZaicodeContinuations, type ZaicodeContinuationStore } from "./zaicodeAutostartContinuation.js";
import type { ZaicodeWorker } from "./zaicodeWorkers.js";
import type { ZaicodeWorkerCapacitySignal, ZaicodeWorkerLimitSignal } from "./zaicodeWorkerSignals.js";
import { readZaicodeDefaultModel } from "./zaicodeDefaultModel.js";
import { useZaicodeStore } from "./zaicodeStore.js";
import type { ZaicodeServices } from "./zaicodeServices.js";
import { isZaicodeProjectDisabled, syncZaicodeDisabledProjects } from "./zaicodeProjectSwitch.js";
import {
  ZAICODE_INAPP_RUNNER_RANK,
  clearZaicodeBeforeRun,
  continueZaicodeMarked,
  orderZaicodeScheduleTargets,
  startZaicodeInMain,
  applyZaicodeScheduleStopRules,
  zaicodeEngineRank,
  zaicodeHomeRows,
  zaicodeTargetIdle,
} from "./zaicodeScheduleRun.js";
import { uiLocale, zaicodeActiveText } from "../i18n/activeText.js";

/**
 * ZAICODE autostart = the SCHEDULER engine (AUDAPACK "prepared launches"): a
 * schedule starts work in one project or in every project of a sidebar
 * section, at a time, every day, every N minutes, or when an engine's quota
 * window refills. The decision is a pure function of the schedule, the
 * watched engine's quota and the clock; firing is exactly-once per occurrence
 * (event ids are persisted), a moment older than the catch-up window is
 * MISSED instead of launched late, and a schedule whose engine is out of
 * quota waits instead of launching into a wall. Runs started through the
 * queue are stopped at the schedule's stop time.
 */

const STORAGE_KEY = "zaicode-autostart-v1";
const CHANGE_EVENT = "zaicode-autostart-changed";
const TICK_MS = 15_000;

let cached: ZaicodeAutostartJob[] | null = null;

export function readZaicodeAutostartJobs(): ZaicodeAutostartJob[] {
  if (cached) return cached;
  try {
    cached = normalizeZaicodeContinuingJobs(JSON.parse(readZaicodeSetting(STORAGE_KEY) ?? "[]"));
  } catch {
    cached = [];
  }
  return cached;
}

export function writeZaicodeAutostartJobs(next: ZaicodeAutostartJob[]): boolean {
  cached = next;
  let persisted = false;
  try {
    if (typeof localStorage !== "undefined") {
      const serialized = JSON.stringify(next);
      localStorage.setItem(STORAGE_KEY, serialized);
      persisted = localStorage.getItem(STORAGE_KEY) === serialized;
    } else {
      persisted = true;
    }
  } catch (err) {
    logger.error("[zaicode-autostart] write failed to persist to storage", { error: err });
    persisted = false;
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
  return persisted;
}

function write(next: ZaicodeAutostartJob[]): boolean {
  return writeZaicodeAutostartJobs(next);
}

export function useZaicodeAutostartJobs(): ZaicodeAutostartJob[] {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener(CHANGE_EVENT, listener);
      return () => window.removeEventListener(CHANGE_EVENT, listener);
    },
    readZaicodeAutostartJobs,
    readZaicodeAutostartJobs,
  );
}

export function addZaicodeAutostartJob(
  partial: Partial<ZaicodeAutostartJob> & { projectPath: string; engineId: string },
): ZaicodeAutostartJob {
  const job = normalizeZaicodeContinuingJobs([
    { ...partial, id: createUuid(), createdAt: Date.now() },
  ])[0]!;
  write([...readZaicodeAutostartJobs(), job]);
  return job;
}

export function updateZaicodeAutostartJob(id: string, patch: Partial<ZaicodeAutostartJob>): boolean {
  return write(
    normalizeZaicodeContinuingJobs(
      readZaicodeAutostartJobs().map((job) =>
        job.id === id ? { ...job, ...patch, id: job.id } : job,
      ),
    ),
  );
}

export function removeZaicodeAutostartJob(id: string): void {
  write(readZaicodeAutostartJobs().filter((job) => job.id !== id));
}

export function decideZaicodeAutostartJob(
  job: import("@zcode/shared").ZaicodeAutostartJob,
  now: number = Date.now(),
): ZaicodeAutostartDecision {
  const engine = zaicodeAutostartWatchedEngine(job);
  const decision = evaluateZaicodeAutostartJob(
    (job as ZaicodeAutostartJob).continuation?.enabled ? { ...job, requireQuota: false } : job,
    engine ? readZaicodeEnginesState().limits[engine] : undefined,
    now,
  );
  if (["disabled", "done", "invalid", "missed"].includes(decision.state)) return decision;
  const { resolved, targets } = scheduleAdmission(job);
  // 项目 OFF 是执行门；不能显示 ready，也不能消耗本次 reset。
  if (targets.length === 0) return {
    ...decision,
    state: "waiting-project",
    reason: resolved.length ? "project switched off" : `no project in ${job.section}`,
  };
  return decision;
}

function scheduleAdmission(job: import("@zcode/shared").ZaicodeAutostartJob) {
  const prefs = useZaicodeSidebarPrefs.getState();
  const resolved = zaicodeScheduleTargets(job, readZaicodeKnownProjects(), prefs.groups, prefs.defaultSlot);
  const targets = resolved.filter((target) => !isZaicodeProjectDisabled(resolveWorkspaceKey({ workspacePath: target.path, workspaceIdentity: target.identity })));
  return { resolved, targets };
}

/**
 * The disabled-project key a single-project schedule is blocked on, resolved
 * exactly the way admission resolves it (the known project's identity when the
 * project is known, its path otherwise). A section schedule answers null: it
 * can name several switched-off projects, and none of them may be switched on
 * behind the operator's back.
 */
export function zaicodeScheduleEnableKey(
  job: Pick<ZaicodeAutostartJob, "targetKind" | "projectPath">,
): string | null {
  if (job.targetKind !== "project") return null;
  const known = readZaicodeKnownProjects().find(
    (project) => project.path.toLowerCase() === job.projectPath.toLowerCase(),
  );
  return resolveWorkspaceKey({
    workspacePath: job.projectPath,
    workspaceIdentity: known?.identity,
  });
}

/** Engine id of the in-app agent: START (`/goal cc all`) in the project's MAIN session (a fresh one only without MAIN). */
export const ZAICODE_AUTOSTART_INAPP_ENGINE = "pool:start";
/** Runner prefix of a ZAICODE agent (work goes through the queue). */
export const ZAICODE_AUTOSTART_AGENT_PREFIX = "agent:";

// The queue services are published by ZaicodeAppRuntime (they live in React context).
let queueServices: ZaicodeServices | null = null;

const continuationStore: ZaicodeContinuationStore = { read: readZaicodeAutostartJobs, update: updateZaicodeAutostartJob, services: () => queueServices, canDispatch: () => useZaicodeStore.getState().autoRun };
export function recordZaicodeScheduledWorkerLimit(worker: ZaicodeWorker, signal: ZaicodeWorkerLimitSignal): boolean {
  return recordZaicodeContinuationWorkerLimit(continuationStore, worker, signal);
}

export function recordZaicodeScheduledWorkerCapacity(
  worker: ZaicodeWorker,
  signal: ZaicodeWorkerCapacitySignal,
  delayMs: number,
  now = Date.now(),
): boolean {
  return recordZaicodeContinuationWorkerCapacity(continuationStore, worker, signal, delayMs, now);
}

export function publishZaicodeQueueServices(services: ZaicodeServices | null): void {
  queueServices = services;
  syncZaicodeDisabledProjects(services);
  void useZaicodeStore.getState().refreshAutoRun(services);
}

/** The published service bundle, or null when the host has not registered. */
export function readZaicodeQueueServices(): ZaicodeServices | null {
  return queueServices;
}

/** The agent hit-and-go work runs on: an enabled one made from a hit-and-go template, created when missing. */
export async function ensureZaicodeHitAndGoAgent(
  services: ZaicodeServices,
): Promise<ZaicodeAgentDefinition> {
  const templates = (await services.agents.listTemplates()).filter((template) => template.hitAndGo);
  const templateIds = new Set(templates.map((template) => template.id));
  const existing = (await services.agents.list()).agents.find(
    (agent) => agent.enabled && agent.templateId !== undefined && templateIds.has(agent.templateId),
  );
  if (existing) return existing;
  const template = templates[0];
  if (!template) throw new Error("no hit-and-go agent template");
  const pool = readZaicodeDefaultModel();
  return services.agents.create({
    name: template.name,
    role: template.role,
    instructions: template.instructions,
    toolPolicy: template.toolPolicy,
    templateId: template.id,
    ...(pool ? { modelSelection: { providerId: pool.providerId, modelId: pool.modelId } } : {}),
  });
}

/** Queues one run of `agentId` in `target` and starts the queue there. */
async function queueRun(
  services: ZaicodeServices,
  agentId: string,
  target: ZaicodeKnownProject,
  job: ZaicodeAutostartJob,
): Promise<{ jobId: string; workspaceKey: string }> {
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: target.path,
    workspaceIdentity: target.identity,
  });
  const task = zaicodeJobTaskText(job.prompt);
  const created = await services.jobs.create({
    workspaceKey,
    workspacePath: target.path,
    ...(target.identity ? { workspaceIdentity: target.identity } : {}),
    agentId,
    title: `Scheduled · ${job.name || "schedule"} · ${task.split("\n")[0]!.slice(0, 60)}`,
    instructions: task,
    priority: 0,
  });
  await services.jobs.pump(workspaceKey);
  return { jobId: created.id, workspaceKey };
}

async function fire(
  job: ZaicodeAutostartJob,
  decision: ZaicodeAutostartDecision,
  manual: boolean,
): Promise<void> {
  const now = Date.now();
  const onceDone = job.trigger === "at" && !manual && !job.continuation.enabled ? { enabled: false } : {};
  const { resolved, targets } = scheduleAdmission(job);
  const where =
    job.targetKind === "section"
      ? `${job.section} (${targets.length})`
      : projectNameOf(job.projectPath);
  if (targets.length === 0) {
    const reason = resolved.length > 0 ? "project switched off" : `no project in ${job.section}`;
    updateZaicodeAutostartJob(job.id, {
      lastResult: `${new Date(now).toLocaleString(uiLocale())} · ${reason}`,
    });
    logger.lifecycle.info("[ZAICODE scheduler] blocked", { scheduleId: job.id, eventId: decision.eventId, reason, manual });
    return;
  }

  // Pre-dispatch persistence check (C2): refuse unsafe dispatch if durable storage cannot be confirmed
  const persisted = updateZaicodeAutostartJob(job.id, {
    lastRunAt: now,
    lastResult: "starting…",
  });
  if (!persisted && typeof localStorage !== "undefined") {
    const reason = "REFUSED: durable storage persistence failed";
    logger.lifecycle.error("[ZAICODE scheduler] durable storage write failed, refusing unsafe dispatch", {
      scheduleId: job.id,
      eventId: decision.eventId,
    });
    updateZaicodeAutostartJob(job.id, {
      lastResult: `${new Date(now).toLocaleString(uiLocale())} · ${reason}`,
    });
    return;
  }

  logger.lifecycle.info("[ZAICODE scheduler] dispatch", { scheduleId: job.id, eventId: decision.eventId, engineId: job.engineId, targetCount: targets.length, manual });
  const announce = (title: string, body: string) => {
    playZaicodeSound("autostart.fire");
    notifyZaicode("autostart.fire", {
      header: zaicodeActiveText("zaicode.autostart.scheduler"),
      title,
      body,
      key: `autostart:${job.id}`,
    });
  };
  const finish = (lastResult: string, runs: ZaicodeScheduledRun[] = [], success: boolean = true) => {
    const current = readZaicodeAutostartJobs().find((candidate) => candidate.id === job.id);
    const updatedFiredEvents =
      success && decision.eventId && !manual
        ? [...(current?.firedEvents ?? job.firedEvents), decision.eventId].slice(-40)
        : current?.firedEvents ?? job.firedEvents;
    updateZaicodeAutostartJob(job.id, {
      firedEvents: updatedFiredEvents,
      lastResult: `${new Date(now).toLocaleString(uiLocale())} · ${lastResult}`,
      ...(runs.length > 0 ? { runs: [...(current?.runs ?? []), ...runs].slice(-20) } : {}),
      ...(success ? onceDone : {}),
    });
    logger.lifecycle.info("[ZAICODE scheduler] result", {
      scheduleId: job.id,
      eventId: decision.eventId,
      runCount: runs.length,
      success,
    });
  };

  const isAgent = job.engineId.startsWith(ZAICODE_AUTOSTART_AGENT_PREFIX);
  const isPool = job.engineId.startsWith("pool:");
  const account =
    isAgent || isPool
      ? undefined
      : readZaicodeEnginesState().accounts.find((candidate) => candidate.id === job.engineId);
  if (!isAgent && !isPool && !account && !job.continuation.enabled) {
    finish("engine not found", [], false);
    return;
  }

  // Conditions (SRC-046): the worst projects first, stopgap work out of the way, busy ones skipped.
  const ordered = orderZaicodeScheduleTargets(
    targets,
    zaicodeHomeRows(),
    job.targetKind === "section" ? job.order : "list",
  );
  const runnerRank = account ? zaicodeEngineRank(account.vendor) : ZAICODE_INAPP_RUNNER_RANK;
  const cleared =
    job.beforeRun !== "none" ? await clearZaicodeBeforeRun(job, ordered, runnerRank) : [];
  const ready = job.onlyWhenIdle ? ordered.filter(zaicodeTargetIdle) : ordered;
  const clearedText = cleared.length > 0 ? ` · before: ${cleared.join(", ")}` : "";
  if (ready.length === 0) {
    finish(`nothing idle to start in${clearedText}`, [], false);
    return;
  }

  if (job.continuation.enabled) {
    const current = readZaicodeAutostartJobs().find((value) => value.id === job.id);
    if (!current) return;
    // 持久化每个项目的 lease 后才能派发；重启复用同一个记录。
    updateZaicodeAutostartJob(job.id, {
      ...(decision.eventId && !manual
        ? { firedEvents: [...job.firedEvents, decision.eventId].slice(-40) }
        : {}),
      continuationRuns: beginZaicodeContinuation(current, ready, manual ? `manual:${now}` : decision.eventId, now),
      ...onceDone,
    });
    await tickZaicodeContinuations(manual ? { ...continuationStore, canDispatch: () => true } : continuationStore, manual || useZaicodeStore.getState().autoRun, now);
    return;
  }

  let options: import("./zaicodeContinue.js").ZaicodeContinueOptions | undefined;
  if (isPool && job.engineId !== ZAICODE_AUTOSTART_INAPP_ENGINE) {
    const separator = job.engineId.indexOf("/", "pool:".length);
    const view = await queueServices?.modelSelection.getView().catch(() => undefined);
    const selection = view && separator > 0 ? completeNewModelSelection(view, { providerId: job.engineId.slice(5, separator), modelId: job.engineId.slice(separator + 1) }) : null;
    if (!selection) { finish("Selected in-app model is unavailable", [], false); return; }
    options = { modelSelection: selection };
  }
  if ((isPool || isAgent) && job.onlyMarked) {
    const outcome = await continueZaicodeMarked(job, ready, now, options);
    finish(`${outcome.runs.length} marked session(s) continued${clearedText}`, outcome.runs, outcome.runs.length > 0);
    if (outcome.runs.length > 0)
      announce(`Marked sessions continued in ${where}`, outcome.lines.join("\n"));
    return;
  }
  // START goes into MAIN (SRC-044): never a new session next to an existing MAIN.
  if (isPool) {
    // 指定模型必须进入真实 v4 payload；不能只把名字列在调度器中。
    const outcome = await startZaicodeInMain(job, ready, now, options);
    finish(`${outcome.runs.length}/${ready.length} START in MAIN${clearedText}`, outcome.runs, outcome.runs.length > 0);
    if (outcome.runs.length > 0) announce(`START in ${where}`, outcome.lines.join("\n"));
    return;
  }
  if (isAgent) {
    const services = queueServices;
    if (!services) {
      finish("the agent queue is not available here", [], false);
      return;
    }
    try {
      const agentId = isAgent
        ? job.engineId.slice(ZAICODE_AUTOSTART_AGENT_PREFIX.length)
        : (await ensureZaicodeHitAndGoAgent(services)).id;
      const runs: ZaicodeScheduledRun[] = [];
      for (const target of ready)
        runs.push({ ...(await queueRun(services, agentId, target, job)), at: now });
      finish(`queued in ${runs.length} project(s)${clearedText}`, runs, runs.length > 0);
      announce(`Queued in ${where}`, zaicodeJobTaskText(job.prompt));
    } catch (error) {
      finish(`queue failed: ${error instanceof Error ? error.message : String(error)}`, [], false);
    }
    return;
  }

  const results = [];
  for (const target of ready) {
    results.push(
      await launchZaicodeWorker({
        account: account!,
        projectPath: target.path,
        ...(job.prompt.trim() ? { prompt: job.prompt } : {}),
      }),
    );
  }
  const ok = results.filter((result) => result.ok).length;
  finish(
    `${results.length === 1 ? results[0]!.message : `${ok}/${results.length} workers started`}${clearedText}`,
    [],
    ok > 0,
  );
  if (ok > 0)
    announce(
      `${account!.short} started in ${where}`,
      `${account!.label} · ${ready.map((target) => target.name).join(", ")}`,
    );
}

export async function runZaicodeAutostartNow(id: string): Promise<void> {
  const job = readZaicodeAutostartJobs().find((candidate) => candidate.id === id);
  if (job) await fire(job, decideZaicodeAutostartJob(job), true);
}

let running = false;

/** One scheduler for the whole app (mount once, in App). */
export function useZaicodeAutostartRunner(): void {
  useEffect(() => {
    if (running) return;
    running = true;
    const offCancelled = onZaicodeWorkerCancelled((workerId) => {
      for (const job of readZaicodeAutostartJobs()) {
        if (!job.continuationRuns.some((run) => run.workerId === workerId)) continue;
        updateZaicodeAutostartJob(job.id, { continuationRuns: job.continuationRuns.map((run) => run.workerId === workerId ? { ...run, state: "stopped", result: "Worker explicitly stopped" } : run) });
      }
    });
    const announcedMissed = new Set<string>();
    const observedStates = new Map<string, string>();
    let ticking = false;
    const tick = async () => {
      if (ticking) return;
      ticking = true;
      try {
        // Schedule 的 enabled 不是 Autopilot；读取主机门后才消耗自动发生次数。
        const autopilot = await useZaicodeStore.getState().refreshAutoRun(queueServices);
        const now = Date.now();
        for (const job of readZaicodeAutostartJobs()) {
          const decision = decideZaicodeAutostartJob(job, now);
          const state = `${autopilot}:${decision.state}:${decision.eventId}:${job.engineId}`;
          if (observedStates.get(job.id) !== state) {
            observedStates.set(job.id, state);
            logger.lifecycle.info("[ZAICODE scheduler] admission", { scheduleId: job.id, engineId: job.engineId, state: decision.state, eventId: decision.eventId, reason: decision.reason, autopilot });
          }
          if (!autopilot || !job.enabled) continue;
          if (decision.state === "due") {
            await fire(job, decision, false);
          } else if (
            decision.state === "missed" &&
            decision.eventId &&
            !job.firedEvents.includes(decision.eventId)
          ) {
            // A missed moment is recorded once so it never fires late.
            const key = `${job.id}|${decision.eventId}`;
            if (!announcedMissed.has(key)) {
              announcedMissed.add(key);
              updateZaicodeAutostartJob(job.id, {
                firedEvents: [...job.firedEvents, decision.eventId].slice(-40),
                lastResult:
                  `missed ${decision.dueAt ? new Date(decision.dueAt).toLocaleString(uiLocale()) : ""}`.trim(),
                ...(job.trigger === "at" ? { enabled: false } : {}),
              });
              playZaicodeSound("autostart.missed");
              notifyZaicode("autostart.missed", {
                header: zaicodeActiveText("zaicode.autostart.scheduler"),
                title: zaicodeActiveText("zaicode.autostart.missed", { name: job.name || projectNameOf(job.projectPath) }),
                body: zaicodeActiveText("zaicode.autostart.dueWhileZaicodeWasClosed", { due: decision.dueAt ? new Date(decision.dueAt).toLocaleString(uiLocale()) : zaicodeActiveText("zaicode.autostart.earlier") }),
                key: `autostart-missed:${job.id}`,
              });
            }
          }
        }
        await applyZaicodeScheduleStopRules(readZaicodeAutostartJobs(), queueServices, (id, due) => {
          const current = readZaicodeAutostartJobs().find((job) => job.id === id);
          if (current) updateZaicodeAutostartJob(id, { runs: current.runs.filter((run) => !due.includes(run.jobId)) });
        }, now);
        await tickZaicodeContinuations(continuationStore, autopilot, now);
      } finally {
        ticking = false;
      }
    };
    const first = window.setTimeout(tick, 5000);
    const timer = window.setInterval(tick, TICK_MS);
    return () => {
      running = false;
      offCancelled();
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);
}
