/* eslint-disable max-lines -- 桌面平台 IPC 集中装配，拆散会让权限边界更难审计；行数随平台能力增长。 */
import { BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, screen } from "electron";
import { readZCodeStdioTapDevState } from "@zcode/services/node";
import {
  DesktopCommandIds,
  appSettingsPatchSchema,
  formatZodError,
  InternalChannels,
  localeSchema,
  nonEmptyStringSchema,
  PlatformChannels,
  rendererLogPayloadSchema,
  stringArraySchema,
  type DesktopCommandId,
  type DesktopCommandOptions,
  type ApplicationIconRequest,
  type Locale,
  type LoadCliMcpFromUserDirectoryRequest,
  type MigrateLegacyCommonMcpRequest,
  type OpenInEditorOptions,
  type SaveCliMcpToUserDirectoryRequest,
  type CreateTempTextAttachmentRequest,
  type UpdateStatePayload,
  type WindowControlsOverlayReadyPayload,
  ZAICODE_SCREEN_MODES,
  type ZaicodeScreenMode,
} from "@zcode/shared";
import { getInstalledEditors } from "./editors.js";
import type { ZaicodeRouterCall, ZaicodeSaipenGoalChange, ZaicodeSaipenStyleChange } from "@zcode/shared";
import {
  callZaicodeRouter,
  getZaicodeRouterInfo,
  openZaicodeRouterDashboard,
  runZaicodeRouterExtraUpdate,
  startZaicodeRouter,
} from "./zaicodeRouter.js";
import { changeZaicodeSaipenGoal, getZaicodeSaipen0, setZaicodeSaipenStyle } from "./zaicodeSaipen0Read.js";
import { registerZaicodeSaipenSwitchIpc } from "./zaicodeSaipenSwitchIpc.js";
import { registerZaicodePersonaIpc } from "./zaicodePersonaIpc.js";
import { showZaicodeNotification } from "./zaicodeNotify.js";
import { getZaicodeRouterHostStatus, setZaicodeRouterMode, setZaicodeRouterExtraUpdateScript } from "./zaicodeRouterHost.js";
import {
  addZaicodeFreeKey,
  bootstrapZaicodeRouter,
  readZaicodeFreeScanInfo,
  scanZaicodeFreeModelsNow,
  checkZaicodeRouterModelsNow,
  troubleshootZaicodeRouter,
} from "./zaicodeRouterBootstrap.js";
import { getZaicodeSubscriptionProxy } from "./zaicodeSubscriptionProxyHost.js";
import { getApplicationIcon } from "./applicationIcons.js";
import { exportLogs } from "./exportLogs.js";
import { resolveCommunityUrl } from "./desktopCommandHandlers.js";
import { openInEditor } from "./openInEditor.js";
import {
  openResourceManager,
  getResourceUsageSnapshot,
  setResourceUsageSamplingActive,
} from "./resourceManagerWindow.js";
import { registerResourceManagerStorageIpc } from "./resourceManagerStorage.js";
import { openDirectorLiveConsole } from "./zaicodeDirectorConsoleOpener.js";
import { applyWindowsTitleBarTheme, getWindowOverlayTheme } from "./desktopWindowChrome.js";
import { syncWindowControlsOverlayForZoomLevel } from "./desktopWindowButtonPosition.js";
import { resolveDesktopZoomLevelFromFactor } from "./desktopZoom.js";
import { resolveDesktopWindowChromeState } from "./desktopWindowChromeState.js";
import { handleWindowUnreadCountSync } from "./desktopWindowLifecycle.js";
import { captureWindowScreenshot, openPathInFileManager } from "./desktopMainIpcHelpers.js";
import { registerCuaPermissionIpcHandlers } from "./desktopCuaPermissionIpc.js";
import {
  registerDesktopBrowserIpcHandlers,
  type AttachBrowserGuest,
  type ReportBrowserScreenshotSurfaceReady,
  type UpdateBrowserGuestViewport,
  type BrowserViewResidencyIpcHandlers,
} from "./desktopBrowserViewIpc.js";
import {
  loadCliMcpFromUserDirectory,
  migrateLegacyCommonMcp,
  saveCliMcpToUserDirectory,
} from "./mcpUserDirectory/index.js";
import { createTempTextAttachment } from "./tempTextAttachment.js";
import { registerDesktopSaveFileIpcHandler } from "./desktopSaveFile.js";
import { registerDesktopPrintToPdfIpcHandler } from "./desktopPrintToPdf.js";
import { registerDesktopClipboardFileDropIpcHandler } from "./desktopClipboardFileDrop.js";
import { registerCuaPipActiveSessionIpc } from "./desktopCuaPipIpc.js";
import {
  effectiveZaicodeSaimailWorkspace,
  enableZaicodeSaimailDefault,
  readZaicodeLauncherPreferences,
  setZaicodeAutoRestartOnCrash,
  setZaicodePixelExact,
  setZaicodeSaimailWorkspace,
  zaicodeSaimailDeskPath,
} from "./zaicodeLauncherPreferences.js";
import { initZaicodeSaimailWorkspace } from "./zaicodeSaimailInit.js";
import { getZaicodeSaimailPostStatus, runZaicodeSaimailPostAction } from "./zaicodeSaimailPost.js";
import { listZaicodeSaimailReadLetters, openZaicodeSaimailLetter } from "./zaicodeSaimailRead.js";
import { parseZaicodeSplashPrefsInput } from "./zaicodeSplashFiles.js";
import { readZaicodeSplashPrefs, setZaicodeSplashPrefs } from "./zaicodeSplashPrefs.js";
import {
  consumeZaicodeResetCredit,
  getZaicodeEnginesState,
  getZaicodeStartWithWindows,
  launchZaicodeExternalWorker,
  prepareZaicodeEngineAccountHome,
  refreshZaicodeEngines,
  setZaicodeEnginesConfig,
  setZaicodeStartWithWindows,
} from "./zaicodeEngines.js";
import { writeZaicodePromptFile } from "./zaicodePromptFiles.js";
import { listZaicodeSystemFonts } from "./zaicodeSystemFonts.js";
import { saveZaicodeSettingsSnapshot } from "./zaicodeSettingsSnapshot.js";
import {
  migrateLegacySettingsSnapshot,
  readPrivateSettingsText,
} from "./zaicodePrivateSettings.js";
import { setZaicodeGlobalHotkeys } from "./zaicodeGlobalHotkeys.js";
import { registerZaicodeProtrailGlobalIpc } from "./zaicodeProtrailGlobal.js";
import { zaicodeQuietOverlayBounds } from "./zaicodeQuietWindows.js";
import { registerZaicodeCustomizationIpc } from "./zaicodeCustomizationHost.js";
import { broadcastHostExecutionLease, registerHostExecutionLeaseIpc } from "./hostExecutionLeaseIpc.js";
import { registerHostRetryIpc } from "./hostRetryIpc.js";
import { registerHostGoalBudgetIpc } from "./hostGoalBudgetIpc.js";
import { registerHostSweepIpc } from "./hostSweepIpc.js";
import {
  hostExecutionLifecycle,
  recoverLostHostExecutions,
  registerHostExecutionLifecycleConsumers,
} from "./hostExecutionLifecycleHost.js";
import { registerZaicodeUpdatesIpc } from "./zaicodeUpdatesHost.js";
import { registerZaicodeSharedLimitsIpc } from "./zaicodeSharedLimitsHost.js";
import { zaicodePixelExactApplied } from "./zaicodeCrispFonts.js";

export function registerPlatformIpcHandlers(options: {
  fetchHelpConfig?: () => Promise<unknown>;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  };
  applyApplicationLocale: (locale: Locale) => Promise<void>;
  resolveSystemLocale: () => Locale;
  focusWorkspaceInExistingWindow: (
    path: string,
    extra?: { skipWindowId?: number },
  ) => { activated: boolean; winId?: number };
  windowWorkspaceMap: Map<number, Set<string>>;
  windowUnreadCountMap: Map<number, number>;
  currentApplicationLocale: () => Locale;
  executeDesktopCommand: (
    command: DesktopCommandId,
    senderWindow?: BrowserWindow | null,
    commandOptions?: DesktopCommandOptions,
  ) => Promise<unknown>;
  acknowledgePostUpdateReleaseNotes: (version: string) => Promise<void>;
  syncActiveTaskSession: (windowId: number, sessionId: string | null) => void;
  syncTaskRealtimeWorkspaceKeys: (windowId: number, workspaceKeys: Iterable<string>) => void;
  /** SRC-373/T-521: arm the executor Host to report a leased session's next run. */
  watchSessionExecution?: (
    windowId: number,
    request: {
      requestId: string;
      sessionId: string;
      workspaceKey: string;
      workspacePath?: string;
    },
  ) => void;
  getUpdateState: () => UpdateStatePayload;
  openUpdateStatusWindow: () => void;
  getDesktopSessionActivity: () => {
    runningAgentSessionCount: number;
  };
  getAutoUpdatePreferences: () => Promise<{
    autoDownloadAndInstallUpdates: boolean;
  }>;
  setAutoDownloadAndInstallUpdates: (enabled: boolean) => Promise<void>;
  // The payload is validated by appSettingsPatchSchema below; the handler receives the
  // parsed patch. Typed as unknown here (the widest contract) and narrowed by the caller;
  // index.ts adapts its typed syncImmediateAppSettings to this signature.
  syncAppSettings: (patch: unknown) => void;
  /** 快捷键设置页录制态开关：true 时 main 重建菜单摘除可配置 accelerator */
  setShortcutRecordingActive?: (active: boolean, ownerWebContentsId?: number | null) => void;
  /** ZAICODE full-exit hotkey (SRC-049): graceful app quit, never hide-to-tray. */
  quitAppForZaicode?: (reason: string) => void;
  /** 桌面端设备标识符（基于 userData 路径的 SHA-256） */
  deviceMid: string;
  /** CDP-on-guest pivot：renderer `<webview>` 上报 guest webContentsId → main attach。 */
  attachBrowserGuest?: AttachBrowserGuest;
  /** renderer 自由尺寸变化 → 当前窗口所属的受控 tab。 */
  updateBrowserGuestViewport?: UpdateBrowserGuestViewport;
  /** 可信 owner renderer 上报的后台截图表面 ready。 */
  reportBrowserScreenshotSurfaceReady?: ReportBrowserScreenshotSurfaceReady;
  /** Browser tab 关闭、挂起、恢复与跨重启 shell IPC。 */
  browserViewResidencyHandlers?: BrowserViewResidencyIpcHandlers;
}) {
  ipcMain.handle(PlatformChannels.SelectDirectory, async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle(PlatformChannels.SelectFile, async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openFile"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle(PlatformChannels.SelectFiles, async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return [];
    }
    return result.filePaths;
  });

  registerDesktopSaveFileIpcHandler(options.logger);
  ipcMain.handle(PlatformChannels.WriteClipboardText, (event, text: unknown) => {
    if (!BrowserWindow.fromWebContents(event.sender) || typeof text !== "string") {
      throw new Error("Invalid clipboard text request");
    }
    // 完整 session 读取是异步操作，浏览器的瞬时 user activation 可能已失效；原生写入由 Main 收口。
    clipboard.writeText(text);
  });
  // T-826: a paste, not a clipboard read: the page gets its ordinary paste event and no
  // new way to look at the clipboard. Only an application window may ask.
  ipcMain.handle(PlatformChannels.PasteIntoFocused, (event) => {
    if (!BrowserWindow.fromWebContents(event.sender)) throw new Error("Invalid paste request");
    event.sender.paste();
  });
  registerDesktopPrintToPdfIpcHandler(options.logger);
  registerDesktopClipboardFileDropIpcHandler();
  // SRC-358/T-510: Host-owned atomic execution admission, not renderer localStorage.
  const hostExecutionLeases = registerHostExecutionLeaseIpc({
    logger: options.logger,
    // SRC-373/T-521: the Host that executes the workspace reports this run's
    // start and terminal, so the lease settles on real execution evidence.
    ...(options.watchSessionExecution
      ? {
          onAdmitted: (
            lease: { leaseId: string; projectKey: string; sessionId: string },
            windowId: number,
          ) =>
            options.watchSessionExecution?.(windowId, {
              requestId: lease.leaseId,
              sessionId: lease.sessionId,
              workspaceKey: lease.projectKey,
            }),
        }
      : {}),
  });
  // SRC-372/T-520 P0-D: the Host owns retry deadlines durably, so a hidden or
  // reloaded renderer no longer decides whether an autonomous retry happens.
  const hostRetryScheduler = registerHostRetryIpc({ logger: options.logger });
  // T-661 / SAIHANDOFF MODE 2 §12: the multiday campaign budget is Host-owned,
  // so renderer navigation, disconnect and Host restart keep the accounting.
  registerHostGoalBudgetIpc({ logger: options.logger });
  // SRC-373/T-521: a terminal execution observed by the Host settles the live
  // lease and the pending retry episode of that session.
  registerHostExecutionLifecycleConsumers({
    leases: hostExecutionLeases,
    retries: hostRetryScheduler,
    onLeaseChanged: broadcastHostExecutionLease,
    logger: options.logger,
  });
  ipcMain.handle(PlatformChannels.GetHostExecutionLifecycle, () =>
    hostExecutionLifecycle().list(),
  );
  // SRC-373/T-522: the Host owns the sweep cadence; the renderer only reacts.
  // T-708: the same tick recovers an executing lease whose terminal event was
  // lost, so a crashed execution cannot hold a session's queue forever.
  registerHostSweepIpc({
    logger: options.logger,
    onDue: () => {
      recoverLostHostExecutions();
    },
  });

  ipcMain.handle(
    PlatformChannels.CreateTempTextAttachment,
    async (_event, payload: CreateTempTextAttachmentRequest) => {
      return createTempTextAttachment(payload);
    },
  );

  registerDesktopBrowserIpcHandlers(
    options.attachBrowserGuest,
    options.updateBrowserGuestViewport,
    options.logger,
    options.reportBrowserScreenshotSurfaceReady,
    options.browserViewResidencyHandlers,
  );

  ipcMain.handle(PlatformChannels.ActivateOrSetWorkspace, (event, path: string) => {
    const validatedPath = nonEmptyStringSchema.parse(path);
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const activated = options.focusWorkspaceInExistingWindow(validatedPath, {
      skipWindowId: senderWin?.id,
    });
    if (activated.activated) {
      return { activated: true };
    }

    if (senderWin) {
      let pathSet = options.windowWorkspaceMap.get(senderWin.id);
      if (!pathSet) {
        pathSet = new Set();
        options.windowWorkspaceMap.set(senderWin.id, pathSet);
        senderWin.on("closed", () => options.windowWorkspaceMap.delete(senderWin.id));
      }
      pathSet.add(validatedPath);
      options.syncTaskRealtimeWorkspaceKeys(senderWin.id, pathSet);
    }
    return { activated: false };
  });

  ipcMain.handle(PlatformChannels.GetResourceUsageSnapshot, (event) => {
    if (event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Resource sampling is unavailable in this frame");
    }
    return getResourceUsageSnapshot(event.sender.id);
  });
  ipcMain.on(PlatformChannels.SetResourceUsageSamplingActive, (event, active: unknown) => {
    if (event.senderFrame === event.sender.mainFrame && typeof active === "boolean") {
      setResourceUsageSamplingActive(event.sender.id, active);
    }
  });
  registerResourceManagerStorageIpc();
  ipcMain.handle(PlatformChannels.GetZCodeStdioTapDevState, () => readZCodeStdioTapDevState());
  ipcMain.on(PlatformChannels.OpenResourceManager, () => {
    openResourceManager();
  });
  ipcMain.on(PlatformChannels.OpenDirectorLiveConsole, (_event, payload: unknown) => {
    const selection =
      payload && typeof payload === "object"
        ? (payload as { directorWorkspaceKey?: string; directorWorkspacePath?: string })
        : null;
    openDirectorLiveConsole(selection);
  });

  ipcMain.handle(
    PlatformChannels.LoadMcpFromUserDirectory,
    async (_event, payload?: LoadCliMcpFromUserDirectoryRequest) => {
      return loadCliMcpFromUserDirectory(payload);
    },
  );

  ipcMain.handle(
    PlatformChannels.SaveMcpToUserDirectory,
    async (_event, payload: SaveCliMcpToUserDirectoryRequest) => {
      try {
        await saveCliMcpToUserDirectory(payload);
        return { success: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.logger.warn("[mcp-user-directory] save failed", message);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    PlatformChannels.MigrateLegacyCommonMcp,
    async (_event, payload?: MigrateLegacyCommonMcpRequest) => {
      return migrateLegacyCommonMcp(payload);
    },
  );

  ipcMain.handle(PlatformChannels.SetTitleBarTheme, (event, theme: string) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow) {
      return;
    }

    if (theme !== "light" && theme !== "dark" && theme !== "system") {
      options.logger.warn("[title-bar-theme] invalid theme:", theme);
      return;
    }

    nativeTheme.themeSource = theme;
    applyWindowsTitleBarTheme(senderWindow, theme === "system" ? getWindowOverlayTheme() : theme);
  });

  ipcMain.handle(PlatformChannels.SetApplicationLocale, (_event, locale: unknown) => {
    const result = localeSchema.safeParse(locale);
    if (!result.success) {
      options.logger.warn("[application-locale] invalid locale:", formatZodError(result.error));
      return;
    }

    return options.applyApplicationLocale(result.data);
  });

  ipcMain.handle(PlatformChannels.GetSystemLocale, () => options.resolveSystemLocale());

  ipcMain.on(PlatformChannels.SyncWindowTabs, (event, paths: string[]) => {
    const result = stringArraySchema.safeParse(paths);
    if (!result.success) {
      options.logger.warn("[sync-window-tabs] invalid payload:", formatZodError(result.error));
      return;
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      options.windowWorkspaceMap.set(win.id, new Set(result.data));
      options.syncTaskRealtimeWorkspaceKeys(win.id, result.data);
    }
  });

  ipcMain.on(PlatformChannels.SyncWindowUnreadCount, (event, payload: unknown) => {
    handleWindowUnreadCountSync(
      BrowserWindow.fromWebContents(event.sender),
      payload,
      options.windowUnreadCountMap,
      options.logger,
    );
  });
  registerCuaPipActiveSessionIpc({
    syncActiveTaskSession: options.syncActiveTaskSession,
    warn: (message) => options.logger.warn(message),
  });
  ipcMain.on(
    PlatformChannels.WindowControlsOverlayReady,
    (event, payload: WindowControlsOverlayReadyPayload) => {
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      if (!senderWindow || !Number.isFinite(payload.zoomLevel)) {
        return;
      }

      // preload 早于 React 页面运行，用它同步到的 zoom 档位先调整 macOS 红绿灯，
      // 避免等 RootStartupLoading 切到 App 页面后才重置位置。
      syncWindowControlsOverlayForZoomLevel(senderWindow, payload.zoomLevel);
    },
  );

  ipcMain.on(PlatformChannels.SyncAppSettings, (_event, payload: unknown) => {
    const result = appSettingsPatchSchema.safeParse(payload);
    if (!result.success) {
      options.logger.warn(
        "[settings] invalid app settings sync payload:",
        formatZodError(result.error),
      );
      return;
    }

    options.syncAppSettings(result.data);
  });

  // 快捷键录制态：renderer 设置页进入/退出录制时通知。macOS 系统菜单会先于 renderer
  // 吃掉按键，录制 menu 通道命令必须先摘掉可配置 accelerator，否则按键直接触发原命令。
  // 附带发起方 webContents id：录制中窗口销毁时 main 侧据此复位（见 index.ts）。
  ipcMain.on(PlatformChannels.SetShortcutRecordingActive, (event, payload: unknown) => {
    if (typeof payload !== "boolean") {
      options.logger.warn("[shortcuts] invalid recording-active payload:", payload);
      return;
    }
    options.setShortcutRecordingActive?.(payload, event.sender.id);
  });

  ipcMain.on(PlatformChannels.Log, (_event, payload: unknown) => {
    const result = rendererLogPayloadSchema.safeParse(payload);
    if (!result.success) {
      options.logger.warn("[renderer-log] invalid payload:", formatZodError(result.error));
      return;
    }
    (
      options.logger as unknown as { fromRenderer(level: string, args: unknown[]): void }
    ).fromRenderer?.(result.data.level, result.data.args);
  });

  ipcMain.handle(PlatformChannels.OpenInFileManager, async (_event, rawPath: string) =>
    openPathInFileManager(rawPath, options.logger),
  );

  registerCuaPermissionIpcHandlers({
    logger: options.logger,
    currentApplicationLocale: options.currentApplicationLocale,
  });

  ipcMain.handle(PlatformChannels.CanOpenCommunity, async (_event, locale: unknown) => {
    const result = localeSchema.safeParse(locale);
    if (!result.success) {
      options.logger.warn("[community] invalid locale:", formatZodError(result.error));
      return false;
    }

    const communityUrl = await resolveCommunityUrl({
      locale: result.data,
      fetchRemoteConfig: options.fetchHelpConfig,
      logger: options.logger,
    });

    return typeof communityUrl === "string" && communityUrl.length > 0;
  });

  ipcMain.handle(
    PlatformChannels.AcknowledgePostUpdateReleaseNotes,
    async (_event, version: string) => {
      const validatedVersion = nonEmptyStringSchema.parse(version);
      await options.acknowledgePostUpdateReleaseNotes(validatedVersion);
    },
  );

  ipcMain.handle(PlatformChannels.GetUpdateState, () => options.getUpdateState());
  ipcMain.handle(PlatformChannels.OpenUpdateStatusWindow, () => {
    options.openUpdateStatusWindow();
  });
  ipcMain.handle(PlatformChannels.GetAutoUpdatePreferences, () =>
    options.getAutoUpdatePreferences(),
  );
  ipcMain.handle(PlatformChannels.GetZaicodeLauncherPreferences, () =>
    readZaicodeLauncherPreferences(),
  );
  ipcMain.handle(PlatformChannels.SetZaicodeAutoRestartOnCrash, (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean")
      throw new TypeError("Expected boolean crash recovery preference");
    return setZaicodeAutoRestartOnCrash(enabled);
  });
  ipcMain.handle(PlatformChannels.SetZaicodeSaimailWorkspace, (_event, workspace: unknown) => {
    if (workspace !== null && typeof workspace !== "string")
      throw new TypeError("Expected SAIMAIL workspace path or null");
    return setZaicodeSaimailWorkspace(workspace);
  });
  ipcMain.handle(PlatformChannels.GetZaicodePixelExact, () => ({
    pixelExact: zaicodePixelExactApplied(),
    screen: readZaicodeLauncherPreferences().screen,
  }));
  ipcMain.handle(PlatformChannels.SetZaicodePixelExact, (_event, mode: unknown) => {
    if (typeof mode !== "boolean" && !ZAICODE_SCREEN_MODES.includes(mode as ZaicodeScreenMode)) {
      throw new TypeError("Expected a screen mode (auto / pixel / smooth) or a boolean");
    }
    const next = setZaicodePixelExact(mode as boolean | ZaicodeScreenMode);
    return { pixelExact: zaicodePixelExactApplied(), screen: next.screen };
  });
  ipcMain.handle(PlatformChannels.GetZaicodeSplashPrefs, () => readZaicodeSplashPrefs());
  ipcMain.handle(PlatformChannels.ZaicodeQuitApp, () => {
    options.quitAppForZaicode?.("hotkey-quit");
    return { ok: true };
  });
  registerZaicodeProtrailGlobalIpc({
    log: (message) => options.logger.info(`[protrail] ${message}`),
    place: zaicodeQuietOverlayBounds,
  });
  // An optional convenience: whatever goes wrong in it must not stop the other handlers, or the app, from starting.
  try {
    registerZaicodeCustomizationIpc({ log: (message) => options.logger.info(`[customization] ${message}`) });
  } catch (error) {
    options.logger.info(`[customization] not available: ${error instanceof Error ? error.message : String(error)}`);
  }
  // T-134: ZAICODE, SAIPEN and SAIMAIL updated one by one; the same rule: never the reason the app does not start.
  try {
    registerZaicodeUpdatesIpc({ log: (message) => options.logger.info(`[updates] ${message}`) });
  } catch (error) {
    options.logger.info(`[updates] not available: ${error instanceof Error ? error.message : String(error)}`);
  }
  // T-371: the shared LIMISAW quota document. Read-only, local, and never a reason the app does not start.
  try {
    registerZaicodeSharedLimitsIpc({ log: (message) => options.logger.info(`[limits] ${message}`) });
  } catch (error) {
    options.logger.info(`[limits] not available: ${error instanceof Error ? error.message : String(error)}`);
  }
  ipcMain.handle(PlatformChannels.SetZaicodeSplashPrefs, (_event, input: unknown) =>
    setZaicodeSplashPrefs(parseZaicodeSplashPrefsInput(input)),
  );
  ipcMain.handle(PlatformChannels.SaveZaicodeSettingsSnapshot, (_event, json: unknown) => {
    if (typeof json !== "string") throw new TypeError("Expected settings snapshot JSON");
    return saveZaicodeSettingsSnapshot(json);
  });
  // The preload asks for this synchronously before the renderer's first render,
  // so a preference resolves before React reads it. A missing or unreadable
  // private document returns null and the renderer uses the neutral defaults.
  ipcMain.on(InternalChannels.ZaicodePrivateSettings, (event) => {
    let text: string | null = null;
    try {
      text = readPrivateSettingsText();
    } catch {
      text = null;
    }
    event.returnValue = text;
  });
  // A pre-repair installation kept its settings in the legacy file and in
  // localStorage. Stored values still win at read time; this only makes sure the
  // private document exists so a later reset cannot drop the operator's choices.
  try {
    const migration = migrateLegacySettingsSnapshot();
    options.logger.info(`[settings] ${migration.detail}`);
  } catch (error) {
    options.logger.info(
      `[settings] migration skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  ipcMain.handle(PlatformChannels.InitZaicodeSaimailWorkspace, (_event, workspace: unknown) => {
    if (typeof workspace !== "string")
      throw new TypeError("Expected SAIMAIL workspace path");
    const trimmed = workspace.trim();
    if (!trimmed) return enableZaicodeSaimailDefault();
    return initZaicodeSaimailWorkspace(trimmed);
  });
  ipcMain.handle(PlatformChannels.GetZaicodeSaimailPost, () =>
    getZaicodeSaimailPostStatus({
      operatorPath: effectiveZaicodeSaimailWorkspace(),
      deskPath: zaicodeSaimailDeskPath(),
    }),
  );
  ipcMain.handle(PlatformChannels.RunZaicodeSaimailPost, (_event, action: unknown) => {
    if (action !== "pair" && action !== "test-letter")
      throw new TypeError("Expected a SAIMAIL post action (pair or test-letter)");
    return runZaicodeSaimailPostAction({
      action,
      operatorPath: effectiveZaicodeSaimailWorkspace(),
      deskPath: zaicodeSaimailDeskPath(),
    });
  });
  ipcMain.handle(PlatformChannels.ListZaicodeSaimailReadLetters, () =>
    listZaicodeSaimailReadLetters({ workspace: effectiveZaicodeSaimailWorkspace() }),
  );
  ipcMain.handle(PlatformChannels.OpenZaicodeSaimailLetter, (_event, input: unknown) => {
    const request = input as { envelopeId?: unknown; state?: unknown };
    if (typeof request?.envelopeId !== "string" || (request?.state !== "UNREAD" && request?.state !== "READ")) {
      throw new TypeError("Expected { envelopeId, state: UNREAD | READ }");
    }
    return openZaicodeSaimailLetter({
      workspace: effectiveZaicodeSaimailWorkspace(),
      envelopeId: request.envelopeId,
      state: request.state,
    });
  });
  ipcMain.handle(PlatformChannels.MoveWindowBy, (event, delta: unknown) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || senderWindow.isDestroyed()) return { success: false };
    const d = delta as { dx?: number; dy?: number };
    const dx = Number(d?.dx) || 0;
    const dy = Number(d?.dy) || 0;
    if (!dx && !dy) return { success: true };
    if (senderWindow.isMaximized()) {
      senderWindow.unmaximize();
    }
    const [x = 0, y = 0] = senderWindow.getPosition();
    senderWindow.setPosition(Math.round(x + dx), Math.round(y + dy));
    return { success: true };
  });
  ipcMain.handle(PlatformChannels.SnapWindowZone, (event, rawZone: unknown) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || senderWindow.isDestroyed()) return { success: false };
    const zone = rawZone as {
      fx: number;
      fy: number;
      fw: number;
      fh: number;
      state?: "normal" | "maximized";
    };
    if (senderWindow.isMinimized()) {
      senderWindow.restore();
    }
    if (zone?.state === "maximized") {
      if (!senderWindow.isMaximized()) {
        senderWindow.maximize();
      }
      return { success: true };
    }
    if (senderWindow.isMaximized()) {
      senderWindow.unmaximize();
    }
    const cursorPoint = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint) || screen.getPrimaryDisplay();
    const workArea = display.workArea;
    const x = Math.round(workArea.x + Math.max(0, Math.min(1, zone.fx)) * workArea.width);
    const y = Math.round(workArea.y + Math.max(0, Math.min(1, zone.fy)) * workArea.height);
    const width = Math.max(300, Math.round(Math.max(0.05, Math.min(1, zone.fw)) * workArea.width));
    const height = Math.max(200, Math.round(Math.max(0.05, Math.min(1, zone.fh)) * workArea.height));
    senderWindow.setBounds({ x, y, width, height });
    return { success: true };
  });
  // Right-button window drag: the window follows the real cursor (read here, not
  // summed from renderer deltas), so fast drags never drift or stall at the edge.
  const windowDrags = new WeakMap<BrowserWindow, { dx: number; dy: number }>();
  ipcMain.on(PlatformChannels.ZaicodeWindowDrag, (event, phase: unknown) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || senderWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    if (phase === "start") {
      let bounds = senderWindow.getBounds();
      if (senderWindow.isMaximized()) {
        const ratio = (cursor.x - bounds.x) / Math.max(1, bounds.width);
        const grabY = cursor.y - bounds.y;
        senderWindow.unmaximize();
        bounds = senderWindow.getBounds();
        windowDrags.set(senderWindow, { dx: Math.round(ratio * bounds.width), dy: Math.min(grabY, bounds.height - 8) });
        senderWindow.setPosition(Math.round(cursor.x - ratio * bounds.width), Math.round(cursor.y - Math.min(grabY, bounds.height - 8)));
        return;
      }
      windowDrags.set(senderWindow, { dx: cursor.x - bounds.x, dy: cursor.y - bounds.y });
      return;
    }
    const drag = windowDrags.get(senderWindow);
    if (!drag) return;
    if (phase === "end") {
      windowDrags.delete(senderWindow);
      return;
    }
    senderWindow.setPosition(Math.round(cursor.x - drag.dx), Math.round(cursor.y - drag.dy));
  });
  ipcMain.handle(PlatformChannels.GetWindowZone, (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || senderWindow.isDestroyed()) return null;
    const bounds = senderWindow.isMaximized() ? senderWindow.getNormalBounds() : senderWindow.getBounds();
    const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const workArea = (screen.getDisplayNearestPoint(center) || screen.getPrimaryDisplay()).workArea;
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return {
      fx: clamp((bounds.x - workArea.x) / workArea.width),
      fy: clamp((bounds.y - workArea.y) / workArea.height),
      fw: clamp(bounds.width / workArea.width),
      fh: clamp(bounds.height / workArea.height),
      state: senderWindow.isMaximized() ? "maximized" : "normal",
    };
  });
  ipcMain.handle(PlatformChannels.GetZaicodeEngines, () => getZaicodeEnginesState());
  ipcMain.handle(PlatformChannels.ConsumeZaicodeResetCredit, (_event, request: unknown) => {
    const record = typeof request === "object" && request !== null ? (request as { accountId?: unknown; creditId?: unknown }) : {};
    return consumeZaicodeResetCredit(record.accountId, record.creditId);
  });
  ipcMain.handle(PlatformChannels.RefreshZaicodeEngines, async (_event, accountId: unknown) => {
    await refreshZaicodeEngines(typeof accountId === "string" && accountId ? accountId : undefined);
    return getZaicodeEnginesState();
  });
  ipcMain.handle(PlatformChannels.SetZaicodeEnginesConfig, (_event, patch: unknown) =>
    setZaicodeEnginesConfig(patch),
  );
  ipcMain.handle(PlatformChannels.LaunchZaicodeExternalWorker, (_event, params: unknown) => {
    const p = params as { cwd?: unknown; command?: unknown; title?: unknown } | null;
    if (typeof p?.cwd !== "string" || typeof p.command !== "string")
      throw new TypeError("Expected worker cwd and command");
    return launchZaicodeExternalWorker({
      cwd: p.cwd,
      command: p.command,
      title: typeof p.title === "string" ? p.title : "ZAICODE worker",
    });
  });
  ipcMain.handle(PlatformChannels.WriteZaicodePromptFile, (_event, text: unknown) => {
    if (typeof text !== "string") throw new TypeError("Expected prompt text");
    return writeZaicodePromptFile(text);
  });
  ipcMain.handle(PlatformChannels.ListZaicodeSystemFonts, () => listZaicodeSystemFonts());
  ipcMain.handle(PlatformChannels.CallZaicodeRouter, (_event, call: unknown) =>
    callZaicodeRouter(call as ZaicodeRouterCall),
  );
  ipcMain.handle(PlatformChannels.GetZaicodeRouterInfo, () => getZaicodeRouterInfo());
  ipcMain.handle(PlatformChannels.StartZaicodeRouter, () => startZaicodeRouter());
  ipcMain.handle(PlatformChannels.OpenZaicodeRouterDashboard, (_event, page: unknown) =>
    openZaicodeRouterDashboard(typeof page === "string" ? page : ""),
  );
  ipcMain.handle(PlatformChannels.RunZaicodeRouterExtraUpdate, () => runZaicodeRouterExtraUpdate());
  ipcMain.handle(PlatformChannels.SetZaicodeRouterExtraUpdate, (_event, path: unknown) => {
    if (path !== null && typeof path !== "string") throw new TypeError("Expected a path or null");
    return setZaicodeRouterExtraUpdateScript(path);
  });
  ipcMain.handle(PlatformChannels.GetZaicodeSaipen0, (_event, projectPath: unknown) =>
    typeof projectPath === "string" && projectPath ? getZaicodeSaipen0(projectPath) : null,
  );
  ipcMain.handle(PlatformChannels.SetZaicodeSaipenStyle, (_event, change: unknown) => {
    const value = change as Partial<ZaicodeSaipenStyleChange> | null;
    if (
      !value ||
      typeof value.projectPath !== "string" ||
      (value.scope !== "user" && value.scope !== "project") ||
      typeof value.key !== "string" ||
      (value.value !== null && typeof value.value !== "string")
    ) {
      throw new TypeError("Expected a SAIPEN style change");
    }
    return setZaicodeSaipenStyle(value as ZaicodeSaipenStyleChange);
  });
  ipcMain.handle(PlatformChannels.ChangeZaicodeSaipenGoal, (_event, change: unknown) => {
    const value = change as Partial<ZaicodeSaipenGoalChange> | null;
    if (
      !value ||
      typeof value.projectPath !== "string" ||
      !value.projectPath ||
      typeof value.goalId !== "string" ||
      (value.action !== "unblock" && value.action !== "done")
    ) {
      throw new TypeError("Expected a SAIPEN goal change");
    }
    return changeZaicodeSaipenGoal(value as ZaicodeSaipenGoalChange);
  });
  registerZaicodeSaipenSwitchIpc();
  registerZaicodePersonaIpc();
  ipcMain.handle(PlatformChannels.ShowZaicodeNotification, (event, input: unknown) => showZaicodeNotification(event, input));
  ipcMain.handle(PlatformChannels.GetZaicodeRouterHost, () => getZaicodeRouterHostStatus());
  ipcMain.handle(PlatformChannels.SetZaicodeRouterMode, (_event, mode: unknown) => {
    if (mode !== "auto" && mode !== "shared" && mode !== "isolated") throw new TypeError("Expected auto, shared or isolated");
    return setZaicodeRouterMode(mode);
  });
  ipcMain.handle(PlatformChannels.BootstrapZaicodeRouter, (_event, options: unknown) =>
    bootstrapZaicodeRouter({ needKey: (options as { needKey?: unknown } | null)?.needKey === true }),
  );
  ipcMain.handle(PlatformChannels.TroubleshootZaicodeRouter, () => troubleshootZaicodeRouter());
  ipcMain.handle(PlatformChannels.ScanZaicodeFreeModels, () => scanZaicodeFreeModelsNow());
  ipcMain.handle(PlatformChannels.CheckZaicodeRouterModels, () => checkZaicodeRouterModelsNow());
  ipcMain.handle(PlatformChannels.GetZaicodeFreeScanInfo, () => readZaicodeFreeScanInfo());
  ipcMain.handle(PlatformChannels.GetZaicodeSubscriptionProxy, () => getZaicodeSubscriptionProxy());
  ipcMain.handle(PlatformChannels.AddZaicodeFreeKey, (_event, input: unknown) => {
    const value = (input ?? {}) as { providerId?: unknown; apiKey?: unknown };
    if (typeof value.providerId !== "string" || typeof value.apiKey !== "string") throw new TypeError("Expected providerId and apiKey");
    return addZaicodeFreeKey(value.providerId, value.apiKey);
  });
  ipcMain.handle(PlatformChannels.PrepareZaicodeEngineAccountHome, (_event, vendor: unknown) =>
    prepareZaicodeEngineAccountHome(typeof vendor === "string" ? vendor : ""),
  );
  ipcMain.handle(PlatformChannels.SetZaicodeGlobalHotkeys, (_event, bindings: unknown) =>
    setZaicodeGlobalHotkeys(bindings),
  );
  ipcMain.handle(PlatformChannels.GetZaicodeStartWithWindows, () => getZaicodeStartWithWindows());
  ipcMain.handle(PlatformChannels.SetZaicodeStartWithWindows, (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new TypeError("Expected boolean");
    return setZaicodeStartWithWindows(enabled);
  });
  ipcMain.handle(
    PlatformChannels.SetAutoDownloadAndInstallUpdates,
    async (_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") {
        return;
      }
      await options.setAutoDownloadAndInstallUpdates(enabled);
    },
  );
  ipcMain.handle(PlatformChannels.GetDesktopSessionActivity, () =>
    options.getDesktopSessionActivity(),
  );
  ipcMain.handle(PlatformChannels.GetDesktopZoomLevel, (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || senderWindow.isDestroyed()) {
      return { zoomLevel: 0 };
    }

    return {
      zoomLevel: resolveDesktopZoomLevelFromFactor(senderWindow.webContents.getZoomFactor()),
    };
  });
  ipcMain.handle(PlatformChannels.GetDesktopWindowChromeState, (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    return resolveDesktopWindowChromeState(senderWindow?.isMaximized() ?? false);
  });
  ipcMain.handle(PlatformChannels.GetInstalledEditors, () => getInstalledEditors());
  ipcMain.handle(
    PlatformChannels.GetApplicationIcon,
    (_event, request: string | ApplicationIconRequest) => getApplicationIcon(request),
  );
  ipcMain.handle(PlatformChannels.GetDeviceId, () => options.deviceMid);
  ipcMain.handle(PlatformChannels.ExportLogs, () => exportLogs());
  ipcMain.handle(PlatformChannels.CaptureWindowScreenshot, async (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    return captureWindowScreenshot(senderWindow);
  });
  ipcMain.handle(
    PlatformChannels.OpenInEditor,
    (_event, payload: { editorId: string; path: string; options?: OpenInEditorOptions }) =>
      openInEditor(payload.editorId, payload.path, payload.options),
  );

  ipcMain.handle(
    PlatformChannels.ExecuteDesktopCommand,
    async (
      event,
      request: string | { command: string; options?: DesktopCommandOptions },
    ) => {
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      const command = typeof request === "string" ? request : request?.command;
      const commandOptions = typeof request === "object" ? request?.options : undefined;
      const isKnownCommand = (Object.values(DesktopCommandIds) as string[]).includes(command);
      if (!isKnownCommand) {
        options.logger.warn("[desktop-command] invalid command:", command);
        return;
      }

      // 返回值直通 renderer 的 executeDesktopCommand promise（GetCuaOsSupport 依赖此行为）。
      return await options.executeDesktopCommand(
        command as DesktopCommandId,
        senderWindow,
        commandOptions,
      );
    },
  );
}
