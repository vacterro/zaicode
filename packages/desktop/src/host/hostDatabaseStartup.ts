import {
  getTasksIndexDatabasePath,
  markTasksStoragePrepared,
  resolveZCodeAgentSpawnCwd,
} from "@zcode/services/storage-startup";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { DatabaseStartupState } from "@zcode/shared";
import { DatabaseStartupCoordinator } from "./databaseStartupCoordinator.js";
import { StartupDiskSampler } from "./startupDiskSampler.js";
import { prepareHostStorage, prepareSessionStorage } from "./storagePreparationProcesses.js";
import type { StartupTimingSink } from "./startupStatusWatch.js";

const BASELINE_BUDGET_MS = 250;
export function createHostDatabaseStartup(options: {
  startupId?: string;
  cwd: string;
  workingDirectories?: string[];
  env?: Record<string, string>;
  publish: (state: DatabaseStartupState) => void;
  initializeServices: () => Promise<void>;
  onFailure: (error: unknown) => void;
  /** Host log line sink for "startup-timing" lines (cold-start diagnosis). */
  log?: (line: string) => void;
}) {
  const abort = new AbortController();
  let sampler: StartupDiskSampler | undefined;
  let attempt = 0;
  const coordinator = new DatabaseStartupCoordinator({
    startupId: options.startupId,
    publish: options.publish,
    prepare: async (report) => {
      attempt += 1;
      const preparedAt = Date.now();
      // Host main-thread stalls make a worker look silent; measure them alongside.
      const loopDelay = monitorEventLoopDelay({ resolution: 20 });
      loopDelay.enable();
      const timing: StartupTimingSink = (event, fields = {}) => {
        if (!options.log) return;
        const extra = Object.entries(fields)
          .map(([key, value]) => ` ${key}=${value}`)
          .join("");
        options.log(
          `startup-timing ${event} attempt=${attempt} t=${Date.now() - preparedAt}ms ` +
            `hostUptime=${Math.round(process.uptime() * 1000)}ms${extra}`,
        );
      };
      const hooks = {
        timing,
        onSlow: () => coordinator.markSlow(),
      };
      timing("prepare.start");
      const preparedPaths = new Set<string>();
      sampler = new StartupDiskSampler({ onSample: (disk) => coordinator.updateDisk(disk) });
      const currentSampler = sampler;
      const observePath = async (path: string) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            currentSampler.addPath(path),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, BASELINE_BUDGET_MS);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        currentSampler.sealBaseline(path);
        coordinator.updateDisk(currentSampler.snapshot());
      };
      try {
        report("preparing_host_storage", "checking");
        const tasksPath = getTasksIndexDatabasePath();
        await observePath(tasksPath);
        currentSampler.start();
        await prepareHostStorage(
          tasksPath,
          (phase, migration) =>
            report("preparing_host_storage", phase, { databaseId: "tasks-index", migration }),
          abort.signal,
          hooks,
        );
        timing("host-storage.prepared");
        markTasksStoragePrepared(tasksPath);
        report("preparing_session_storage", "checking");
        const candidates = options.workingDirectories?.length
          ? options.workingDirectories
          : [options.cwd];
        const directories = new Set<string>();
        for (const candidate of candidates) {
          // 历史项目 ENOTDIR/无权限不是数据库失败；与普通 Agent 使用同一 cwd 选择规则。
          const { cwd } = await resolveZCodeAgentSpawnCwd({
            requestedCwd: candidate,
            workspacePath: candidate,
            spawnFallbackCwd: options.cwd,
          });
          directories.add(cwd);
        }
        // 相对 sessionDbPath 按实际进程 cwd 解析；不能先准备 fallback 下的另一个空库。
        const pendingDirectories = [...directories];
        for (const [index, cwd] of pendingDirectories.entries())
          await prepareSessionStorage({
            cwd,
            env: options.env,
            signal: abort.signal,
            preparedPaths,
            report: (phase, details) =>
              report("preparing_session_storage", phase, {
                databaseId: details?.databaseId ?? "session",
                migration: details?.migration,
                finalDatabase: index === pendingDirectories.length - 1,
              }),
            observePath,
            hooks,
            timingName: `session-worker-${index}`,
          });
        timing("session-storage.prepared", { databases: pendingDirectories.length });
        report("starting_services");
        await options.initializeServices();
        timing("services.ready");
      } catch (error) {
        try {
          options.onFailure(error);
        } catch {
          /* 诊断失败不覆盖原始错误。 */
        }
        throw error;
      } finally {
        loopDelay.disable();
        timing("prepare.end", {
          loopDelayMaxMs: Math.round(loopDelay.max / 1e6),
          loopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e6),
        });
        currentSampler.stop();
        coordinator.updateDisk(currentSampler.snapshot());
      }
    },
  });
  return {
    coordinator,
    dispose: () => {
      // 先停协调器再中止准备：待执行的自动重试若还活着，会在宿主退出时再发起一次
      // SQL（SRC-317:T-426）。只 abort 不取消，等于把自动恢复留在关机之后。
      coordinator.dispose();
      abort.abort();
      sampler?.stop();
    },
  };
}
