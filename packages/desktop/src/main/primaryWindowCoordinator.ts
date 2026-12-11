import type { StartupWindowBootstrap } from "./startupWorkspace.js";

interface WindowLike {
  destroy?(): void;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized?(): boolean;
  isRendererCrashed?(): boolean;
  webContents?: {
    isCrashed?: () => boolean;
    isLoading?: () => boolean;
    isWaitingForResponse?: () => boolean;
  };
  restore?(): void;
  show(): void;
  focus?(): void;
}

interface PrimaryWindowCoordinatorDeps {
  listWindows(): WindowLike[];
  resolveStartupWindowBootstrap(): Promise<StartupWindowBootstrap>;
  createWindow(startupBootstrap: StartupWindowBootstrap): void;
  canCreateWindow?: (reason: string) => boolean;
  /**
   * SRC-060: a window the start-up splash is holding must not be shown from
   * here. Tray, dock and app-activate all route through this coordinator, so
   * clicking the tray icon during start-up revealed a half-loaded window with
   * the splash still floating over it -- exactly what "the splash stays until
   * the app is ready" forbids. The splash hand-over owns the reveal.
   */
  isHeldWindow?: (window: WindowLike) => boolean;
  /**
   * T-735: a window is not healthy merely because its renderer did not crash.
   * The tray/dock/activate reveal used to stop at show/focus and left a frozen,
   * partly gray window on screen. Main owns the real signals (the
   * `unresponsive`/`responsive` events plus `isWaitingForResponse`) and the
   * bounded, host-preserving reload; the coordinator only asks and delegates.
   */
  isRendererUnhealthy?: (window: WindowLike) => boolean;
  recoverUnhealthyRenderer?: (window: WindowLike, reason: string) => void;
  /**
   * T-735: the synchronous signals above miss a renderer that froze while it
   * was hidden and has not emitted `unresponsive` yet. A bounded active probe
   * (main asks the renderer to execute a trivial script and times out) is the
   * actual health check; main owns the timeout and the reload that follows.
   */
  probeRendererHealth?: (window: WindowLike, reason: string) => void;
  logger: {
    info(message: string): void;
  };
}

export function createPrimaryWindowCoordinator(deps: PrimaryWindowCoordinatorDeps) {
  let pendingEnsurePromise: Promise<void> | null = null;

  function isRendererCrashed(window: WindowLike): boolean {
    return Boolean(window.isRendererCrashed?.() || window.webContents?.isCrashed?.());
  }

  function revealExistingWindow(reason: string): boolean {
    for (const existingWindow of deps.listWindows()) {
      if (existingWindow.isDestroyed()) {
        continue;
      }

      if (isRendererCrashed(existingWindow)) {
        // renderer native crash 后 BrowserWindow 仍可能存活；继续复用会让 macOS 激活时只显示白屏空壳。
        existingWindow.destroy?.();
        deps.logger.info("[primary-window] discarded crashed renderer window");
        continue;
      }

      if (existingWindow.isMinimized?.()) {
        existingWindow.restore?.();
      }
      if (deps.isHeldWindow?.(existingWindow)) {
        deps.logger.info("primary window is held by the start-up splash; leaving the reveal to it");
        return true;
      }
      if (!existingWindow.isVisible()) {
        existingWindow.show();
      }
      existingWindow.focus?.();
      // A live-but-hung renderer keeps the window open while the operator sees
      // an old frame and no response. Check health after the reveal and ask main
      // for one bounded reload; a healthy window never pays more than this probe.
      if (deps.isRendererUnhealthy?.(existingWindow)) {
        deps.logger.info(
          `[primary-window] existing window renderer is not responding (${reason}); requesting bounded recovery`,
        );
        deps.recoverUnhealthyRenderer?.(existingWindow, reason);
      } else {
        // Not obviously hung: verify the event loop actually answers. The probe
        // is fire-and-forget so the reveal itself is never delayed.
        deps.probeRendererHealth?.(existingWindow, reason);
      }
      return true;
    }

    return false;
  }

  async function ensurePrimaryWindow(reason: string) {
    if (deps.canCreateWindow && !deps.canCreateWindow(reason)) {
      // 强制升级是进程级 gate，activate/dock/tray/open-url 等入口也必须共享同一阻断边界。
      deps.logger.info(`[primary-window] window creation blocked (${reason})`);
      return;
    }

    if (revealExistingWindow(reason)) {
      deps.logger.info(`[primary-window] reused existing window (${reason})`);
      return;
    }

    if (pendingEnsurePromise) {
      deps.logger.info(`[primary-window] window creation already pending (${reason})`);
      return pendingEnsurePromise;
    }

    // macOS 上应用冷启动时，app.activate 可能和启动阶段异步并发到达。
    // 如果 ready 和 activate 都各自 resolveStartupWindowBootstrap 后直接 createWindow，
    // 最新版首次启动就可能并发创建两个主窗口。这里用单飞 promise 收敛成一次创建。
    deps.logger.info(`[primary-window] creating main window (${reason})`);
    pendingEnsurePromise = deps
      .resolveStartupWindowBootstrap()
      .then((startupBootstrap) => {
        if (revealExistingWindow(reason)) {
          deps.logger.info(`[primary-window] window became available before create (${reason})`);
          return;
        }

        deps.createWindow(startupBootstrap);
      })
      .finally(() => {
        pendingEnsurePromise = null;
      });

    return pendingEnsurePromise;
  }

  return {
    ensurePrimaryWindow,
  };
}
