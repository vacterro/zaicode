import { recordArmsCustomEventForE2E } from "@zcode/ui";
import { DesktopCommandIds, buildLocalMediaPreviewUrl, type IPlatformService } from "@zcode/shared";

import { desktopBrowserPlatformBridge } from "./desktopBrowserPlatformBridge.js";

export function createDesktopPlatform(options: {
  isLocalDevelopmentRuntime: boolean;
}): IPlatformService {
  return {
    getResourceUsageSnapshot: window.zcode.getResourceUsageSnapshot,
    setResourceUsageSamplingActive: window.zcode.setResourceUsageSamplingActive,
    canSelectFilePath: true,
    createLocalMediaPreviewUrl: buildLocalMediaPreviewUrl,
    isLocalDevelopmentRuntime: options.isLocalDevelopmentRuntime,
    selectDirectory: () => window.zcode.selectDirectory(),
    writeClipboardText: (text) => window.zcode.writeClipboardText(text),
    // Absent in an older preload: the box keeps its usual right-click menu then.
    pasteIntoFocused: window.zcode.pasteIntoFocused
      ? () => window.zcode.pasteIntoFocused!()
      : undefined,
    writeClipboardFiles: window.zcode.writeClipboardFiles
      ? (paths) => window.zcode.writeClipboardFiles!(paths)
      : undefined,
    // T-640: conditional like printPageToPdf — the UI detects the capability by
    // presence, so an older preload must leave it undefined rather than fail late.
    registerSaipenSource: window.zcode.registerSaipenSource
      ? (request) => window.zcode.registerSaipenSource!(request)
      : undefined,
    collectSaipenProducer: window.zcode.collectSaipenProducer
      ? (request) => window.zcode.collectSaipenProducer!(request)
      : undefined,
    selectFile: () => window.zcode.selectFile(),
    selectFiles: () => window.zcode.selectFiles?.() ?? Promise.resolve([]),
    createTempTextAttachment: (payload) => window.zcode.createTempTextAttachment(payload),
    onRemoteConnectionLog: (handler) => window.zcode.onRemoteConnectionLog(handler),
    onRemoteSessionClosed: (handler) => window.zcode.onRemoteSessionClosed(handler),
    activateOrSetWorkspace: (path) =>
      window.zcode.activateOrSetWorkspace?.(path) ?? Promise.resolve({ activated: false }),
    connectRemote: (remoteOptions, requestId, context) =>
      window.zcode.connectRemote(remoteOptions, requestId, context),
    cancelPendingRemoteConnection: (requestId) =>
      window.zcode.cancelPendingRemoteConnection?.(requestId) ?? Promise.resolve(),
    bindRemoteWorkspaceSessionContext: (context) =>
      window.zcode.bindRemoteWorkspaceSessionContext?.(context) ?? Promise.resolve(),
    disposeRemoteSession: (sessionId) => window.zcode.disposeRemoteSession(sessionId),
    isDockerAvailable: () => window.zcode.isDockerAvailable(),
    listWSLDistros: () => window.zcode.listWSLDistros(),
    listDockerContainers: () => window.zcode.listDockerContainers(),
    listSSHConfigAliases: () => window.zcode.listSSHConfigAliases(),
    loadMcpFromUserDirectory: (payload) => window.zcode.loadMcpFromUserDirectory(payload),
    saveMcpToUserDirectory: (payload) => window.zcode.saveMcpToUserDirectory(payload),
    migrateLegacyCommonMcp: (payload) => window.zcode.migrateLegacyCommonMcp(payload),
    openExternal: (url) => window.zcode.openExternal(url),
    openFeedback: () => window.zcode.executeDesktopCommand(DesktopCommandIds.OpenFeedback),
    openCommunity: () => window.zcode.executeDesktopCommand(DesktopCommandIds.OpenCommunity),
    canOpenCommunity: (locale) => window.zcode.canOpenCommunity(locale),
    openInFileManager: (path) => window.zcode.openInFileManager(path),
    openExternalFile: (path) => window.zcode.openExternalFile(path),
    openCuaPermissionOnboarding: window.zcode.openCuaPermissionOnboarding
      ? (permissionOptions) =>
          window.zcode.openCuaPermissionOnboarding?.(permissionOptions) ??
          Promise.resolve({ success: false, error: "not_supported" })
      : undefined,
    // Found by the SRC-060 adapter guard test: preload exposed it, nothing mapped it,
    // so closing the permission guide never cancelled its onboarding participant.
    cancelCuaPermissionOnboarding: window.zcode.cancelCuaPermissionOnboarding
      ? (operationId) => window.zcode.cancelCuaPermissionOnboarding!(operationId)
      : undefined,
    prepareCuaHelperPermissionDrag: window.zcode.prepareCuaHelperPermissionDrag
      ? () =>
          window.zcode.prepareCuaHelperPermissionDrag?.() ??
          Promise.resolve({ success: false, error: "not_supported" })
      : undefined,
    startCuaHelperPermissionDrag: window.zcode.startCuaHelperPermissionDrag
      ? () => window.zcode.startCuaHelperPermissionDrag?.()
      : undefined,
    registerOAuthState: (payload) => window.zcode.registerOAuthState(payload),
    onOAuthCallback: (callback) => window.zcode.onOAuthCallback(callback),
    onPaymentCallback: (callback) => window.zcode.onPaymentCallback(callback),
    onShareImport: (callback) => window.zcode.onShareImport?.(callback) ?? (() => {}),
    notifyRendererReady: () => window.zcode.notifyRendererReady(),
    reportTelemetryEvent: (payload) => window.zcode.reportTelemetryEvent(payload),
    reportArmsCustomEvent: (payload) => {
      recordArmsCustomEventForE2E(payload);
      return window.zcode.reportArmsCustomEvent(payload);
    },
    getRendererActionTraceConfig: window.zcode.getRendererActionTraceConfig
      ? () => window.zcode.getRendererActionTraceConfig!()
      : undefined,
    onRendererActionTraceConfigChanged: window.zcode.onRendererActionTraceConfigChanged
      ? (callback) => window.zcode.onRendererActionTraceConfigChanged!(callback)
      : undefined,
    reportLocalTtftBatch: (batch) => window.zcode.reportLocalTtftBatch(batch),
    reportRendererActionTraceBatch: window.zcode.reportRendererActionTraceBatch
      ? (batch) => window.zcode.reportRendererActionTraceBatch!(batch)
      : undefined,
    reportRendererHeapSample: window.zcode.reportRendererHeapSample
      ? (sample) => window.zcode.reportRendererHeapSample!(sample)
      : undefined,
    showTaskNotification: (payload) => window.zcode.showTaskNotification(payload),
    syncWindowTabs: (paths) => window.zcode.syncWindowTabs(paths),
    syncWindowUnreadCount: (count) => window.zcode.syncWindowUnreadCount(count),
    syncActiveTaskSession: (sessionId) => window.zcode.syncActiveTaskSession(sessionId),
    syncAppSettings: (patch) => window.zcode.syncAppSettings?.(patch),
    setShortcutRecordingActive: (active) => window.zcode.setShortcutRecordingActive?.(active),
    onFocusTab: (handler) => window.zcode.onFocusTab(handler),
    onNewTab: (handler) => window.zcode.onNewTab(handler),
    onCloseActiveContextRequest: (handler) =>
      window.zcode.onCloseActiveContextRequest?.(handler) ?? (() => {}),
    onOpenBrowserUrl: (handler) => window.zcode.onOpenBrowserUrl?.(handler) ?? (() => {}),
    onBrowserViewScreenshotSurfacePrepare: (handler) =>
      window.zcode.onBrowserViewScreenshotSurfacePrepare?.(handler) ?? (() => {}),
    onBrowserViewScreenshotSurfaceRelease: (handler) =>
      window.zcode.onBrowserViewScreenshotSurfaceRelease?.(handler) ?? (() => {}),
    browserViewScreenshotSurfaceReady: (payload) =>
      window.zcode.browserViewScreenshotSurfaceReady?.(payload),
    ...desktopBrowserPlatformBridge,
    onNewTask: (handler) => window.zcode.onNewTask(handler),
    onOpenWorkspace: (handler) => {
      // 开发态或升级后的旧窗口可能仍运行未暴露 onOpenWorkspace 的 preload，
      // renderer 直接调用会在启动时崩溃。这里和 activateOrSetWorkspace 一样做兼容兜底，
      // 缺少该 bridge 时只禁用原生菜单回调，不影响应用继续打开。
      return window.zcode.onOpenWorkspace?.(handler) ?? (() => {});
    },
    onOpenWorkspacePath: (handler) => window.zcode.onOpenWorkspacePath?.(handler) ?? (() => {}),
    onOpenFeedbackDialog: (handler) => window.zcode.onOpenFeedbackDialog?.(handler) ?? (() => {}),
    onOpenTicketsPanel: (handler) => window.zcode.onOpenTicketsPanel?.(handler) ?? (() => {}),
    onWindowFullscreenChanged: (handler) => window.zcode.onWindowFullscreenChanged(handler),
    getDesktopWindowChromeState: window.zcode.getDesktopWindowChromeState
      ? () => window.zcode.getDesktopWindowChromeState!()
      : undefined,
    onDesktopWindowChromeStateChanged: window.zcode.onDesktopWindowChromeStateChanged
      ? (handler) => window.zcode.onDesktopWindowChromeStateChanged!(handler)
      : undefined,
    getWindowControlsOverlayMetrics: () => window.zcode.getWindowControlsOverlayMetrics?.() ?? null,
    onWindowControlsOverlayChanged: (handler) =>
      window.zcode.onWindowControlsOverlayChanged?.(handler) ?? (() => {}),
    getDesktopZoomLevel: () =>
      window.zcode.getDesktopZoomLevel?.() ?? Promise.resolve({ zoomLevel: 0 }),
    onDesktopZoomLevelChanged: (handler) =>
      window.zcode.onDesktopZoomLevelChanged?.(handler) ?? (() => {}),
    onTaskNotificationClick: (handler) => window.zcode.onTaskNotificationClick(handler),
    exportLogs: () => window.zcode.exportLogs(),
    captureWindowScreenshot: () =>
      window.zcode.captureWindowScreenshot?.() ?? Promise.resolve(null),
    onUpdateReady: (callback) => window.zcode.onUpdateReady(callback),
    onUpdateCheckResult: (callback) => window.zcode.onUpdateCheckResult(callback),
    onUpdateStateChanged: (callback) => window.zcode.onUpdateStateChanged?.(callback) ?? (() => {}),
    getUpdateState: () =>
      window.zcode.getUpdateState?.() ?? Promise.resolve({ kind: "idle", enabled: true }),
    downloadUpdate: () => window.zcode.downloadUpdate?.() ?? Promise.resolve(),
    cancelUpdateDownload: () => window.zcode.cancelUpdateDownload?.() ?? Promise.resolve(),
    openUpdateStatusWindow: () => window.zcode.openUpdateStatusWindow?.() ?? Promise.resolve(),
    getAutoUpdatePreferences: () =>
      window.zcode.getAutoUpdatePreferences?.() ??
      Promise.resolve({ autoDownloadAndInstallUpdates: false }),
    setAutoDownloadAndInstallUpdates: (enabled) =>
      window.zcode.setAutoDownloadAndInstallUpdates?.(enabled) ?? Promise.resolve(),
    // ZAICODE 启动器偏好：preload 已暴露，但此前没有映射进 IPlatformService，
    // 导致 设置 -> ZAICODE 的 SAIMAIL 输入框与「崩溃后重启」开关一直是禁用态。
    getZaicodeLauncherPreferences: window.zcode.getZaicodeLauncherPreferences
      ? () => window.zcode.getZaicodeLauncherPreferences!()
      : undefined,
    setZaicodeAutoRestartOnCrash: window.zcode.setZaicodeAutoRestartOnCrash
      ? (enabled) => window.zcode.setZaicodeAutoRestartOnCrash!(enabled)
      : undefined,
    setZaicodeSaimailWorkspace: window.zcode.setZaicodeSaimailWorkspace
      ? (workspace) => window.zcode.setZaicodeSaimailWorkspace!(workspace)
      : undefined,
    initZaicodeSaimailWorkspace: window.zcode.initZaicodeSaimailWorkspace
      ? (workspace) => window.zcode.initZaicodeSaimailWorkspace!(workspace)
      : undefined,
    getZaicodeSaimailPost: window.zcode.getZaicodeSaimailPost
      ? () => window.zcode.getZaicodeSaimailPost!()
      : undefined,
    runZaicodeSaimailPost: window.zcode.runZaicodeSaimailPost
      ? (action) => window.zcode.runZaicodeSaimailPost!(action)
      : undefined,
    listZaicodeSaimailReadLetters: window.zcode.listZaicodeSaimailReadLetters
      ? () => window.zcode.listZaicodeSaimailReadLetters!()
      : undefined,
    openZaicodeSaimailLetter: window.zcode.openZaicodeSaimailLetter
      ? (input) => window.zcode.openZaicodeSaimailLetter!(input)
      : undefined,
    getZaicodePixelExact: window.zcode.getZaicodePixelExact
      ? () => window.zcode.getZaicodePixelExact!()
      : undefined,
    setZaicodePixelExact: window.zcode.setZaicodePixelExact
      ? (mode) => window.zcode.setZaicodePixelExact!(mode)
      : undefined,
    // SRC-060: the splash pair was exposed by preload but never mapped here, so
    // Settings -> Start-up splash stayed disabled and the preferences never
    // loaded. Found independently on this machine and in the cloud, from the
    // same evidence: the bridge, the channels and the main-process handlers all
    // existed, and every control in ZaicodeSplashSettings that guards on
    // platform.setZaicodeSplashPrefs was permanently disabled while apply() was
    // a silent no-op. Both fixes are the same three lines, so the merge kept
    // one implementation and this comment carries both explanations.
    getZaicodeSplashPrefs: window.zcode.getZaicodeSplashPrefs
      ? () => window.zcode.getZaicodeSplashPrefs!()
      : undefined,
    setZaicodeSplashPrefs: window.zcode.setZaicodeSplashPrefs
      ? (input) => window.zcode.setZaicodeSplashPrefs!(input)
      : undefined,
    saveZaicodeSettingsSnapshot: window.zcode.saveZaicodeSettingsSnapshot
      ? (json) => window.zcode.saveZaicodeSettingsSnapshot!(json)
      : undefined,
    // T-278：preload 已有字体 IPC；共享 UI 通过平台契约访问，避免绕过 provider。
    listZaicodeSystemFonts: window.zcode.listZaicodeSystemFonts
      ? () => window.zcode.listZaicodeSystemFonts!()
      : undefined,
    moveWindowBy: window.zcode.moveWindowBy
      ? (delta) => window.zcode.moveWindowBy!(delta)
      : undefined,
    snapWindowZone: window.zcode.snapWindowZone
      ? (zone) => window.zcode.snapWindowZone!(zone)
      : undefined,
    getDesktopSessionActivity: () =>
      window.zcode.getDesktopSessionActivity?.() ??
      Promise.resolve({ runningAgentSessionCount: 0 }),
    // SRC-358/T-510: Host-owned execution admission; absent when the Host has no lease surface.
    acquireHostExecutionLease: window.zcode.acquireHostExecutionLease
      ? (request) => window.zcode.acquireHostExecutionLease!(request)
      : undefined,
    markHostExecutionAccepted: window.zcode.markHostExecutionAccepted
      ? (request) => window.zcode.markHostExecutionAccepted!(request)
      : undefined,
    releaseHostExecutionLease: window.zcode.releaseHostExecutionLease
      ? (request) => window.zcode.releaseHostExecutionLease!(request)
      : undefined,
    onHostExecutionLeaseChanged: window.zcode.onHostExecutionLeaseChanged
      ? (callback) => window.zcode.onHostExecutionLeaseChanged!(callback)
      : undefined,
    getZCodeStdioTapDevState: () =>
      window.zcode.getZCodeStdioTapDevState?.() ??
      Promise.resolve({ enabled: false, visible: false, logDir: "", statePath: "" }),
    onSettingsChanged: (callback) => window.zcode.onSettingsChanged?.(callback) ?? (() => {}),
    onApplicationLocaleChanged: (callback) =>
      window.zcode.onApplicationLocaleChanged?.(callback) ?? (() => {}),
    onPostUpdateReleaseNotes: (callback) => window.zcode.onPostUpdateReleaseNotes(callback),
    acknowledgePostUpdateReleaseNotes: (version) =>
      window.zcode.acknowledgePostUpdateReleaseNotes(version),
    skipUpdateVersion: (version) => window.zcode.skipUpdateVersion?.(version) ?? Promise.resolve(),
    quitAndInstallUpdate: () => window.zcode.quitAndInstallUpdate(),
    getInstalledEditors: () => window.zcode.getInstalledEditors(),
    getApplicationIcon: (bundleId) =>
      window.zcode.getApplicationIcon?.(bundleId) ?? Promise.resolve(null),
    openInEditor: (editorId, path, editorOptions) =>
      window.zcode.openInEditor(editorId, path, editorOptions),
    executeDesktopCommand: (command, options) =>
      window.zcode.executeDesktopCommand(command, options),
    setApplicationLocale: (locale) => window.zcode.setApplicationLocale(locale),
    getSystemLocale: () =>
      window.zcode.getSystemLocale?.() ??
      Promise.resolve(navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US"),
    setTitleBarTheme: (theme) => window.zcode.setTitleBarTheme(theme),
    getDeviceId: () =>
      (window as Window & { __ZCODE_DEVICE_ID__?: string }).__ZCODE_DEVICE_ID__ ?? "",
  };
}
