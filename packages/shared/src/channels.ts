/* eslint-disable max-lines -- 通信频道和请求响应映射必须集中定义，避免跨进程 channel 字符串散落。 */
import type {
  ResourceUsageSnapshot,
  LoadCliMcpFromUserDirectoryRequest,
  LoadCliMcpFromUserDirectoryResult,
  MigrateLegacyCommonMcpRequest,
  MigrateLegacyCommonMcpResult,
  SaveCliMcpToUserDirectoryRequest,
} from "./index.js";
import type { OAuthStateRegistration } from "./oauth.js";
import type { AppSettings, Locale } from "./protocol.js";
import type { StorageCleanRequest, StorageCleanResult, StorageUsageSnapshot } from "./storage.js";
import type {
  ArmsCustomEventPayload,
  ConfigureFinalArmsCustomEventE2ERequest,
  FinalArmsCustomEventE2EEntry,
  RendererTelemetryEventPayload,
  TelemetryRendererContext,
} from "./telemetry.js";
import type {
  RendererActionTraceBatchV1,
  RendererActionTraceConfigV1,
} from "./rendererActionTrace.js";
import type { RendererHeapSample } from "./validation.js";
import type { ZaicodeSplashPrefsInput, ZaicodeSplashPrefsState } from "./zaicode-splash.js";
import type {
  ZaicodeSaimailPostAction,
  ZaicodeSaimailPostResult,
  ZaicodeSaimailPostStatus,
} from "./zaicode-saimail-post.js";
import type {
  ZaicodeSaimailOpenedLetter,
  ZaicodeSaimailReadLetterList,
} from "./zaicode-saimail-read.js";
import type { ZaicodeProtrailGlobalStatus } from "./zaicode-protrail.js";
import type { ZaicodeScreenMode } from "./zaicode-screen.js";
import type { ZaicodeResetConsumeResult } from "./zaicode-reset-credits.js";
import type {
  ZaicodeCustomizationChange,
  ZaicodeCustomizationInfo,
  ZaicodeCustomizationKind,
  ZaicodeCustomPresetEntry,
  ZaicodeCustomPresetReadResult,
  ZaicodeCustomPresetWriteRequest,
  ZaicodeCustomSoundList,
  ZaicodeCustomSoundReadResult,
  ZaicodeCustomSoundWriteRequest,
  ZaicodeCustomWriteResult,
} from "./zaicode-customization.js";
import type {
  CancelPendingRemoteConnectionRequest,
  BindRemoteWorkspaceSessionContextRequest,
  BrowserViewScreenshotSurfacePreparePayload,
  BrowserViewScreenshotSurfaceReadyPayload,
  BrowserViewScreenshotSurfaceReleasePayload,
  BrowserViewCloseTabNotification,
  BrowserViewCloseTabRequest,
  BrowserViewResidencyReportPayload,
  BrowserViewResidencyTransitionPayload,
  BrowserViewRestoredTabShell,
  BrowserViewRestoreTabsRequest,
  BrowserViewViewportChangedPayload,
  ConnectRemoteRequest,
  DesktopCommandId,
  DesktopCommandRequest,
  DesktopTitleBarTheme,
  DockerContainerInfo,
  EmbeddedBrowserOpenUrlRequest,
  EditorInfo,
  CreateTempTextAttachmentRequest,
  CreateTempTextAttachmentResult,
  SaveFileRequest,
  SaveFileResult,
  RegisterSaipenSourceRequest,
  RegisterSaipenSourceResult,
  CollectSaipenProducerRequest,
  CollectSaipenProducerResult,
  WriteClipboardFilesResult,
  PrintPageToPdfResult,
  OpenInEditorOptions,
  PostUpdateReleaseNotesPayload,
  RemoteSessionClosedEvent,
  SSHConfigAliasOption,
  TaskNotificationPayload,
  WSLDistro,
  UpdateCheckResultPayload,
  UpdateStatePayload,
  DesktopZoomState,
  DesktopWindowChromeState,
  WindowControlsOverlayMetrics,
  WindowControlsOverlayReadyPayload,
} from "./platform.js";
import type { BrowserViewportSize } from "./browser-use/command-metadata.js";
import type {
  CuaAccessibilitySettingsResult,
  OpenCuaPermissionOnboardingOptions,
  PrepareCuaHelperPermissionDragResult,
} from "./cuaAccessibilitySettings.js";

// ============================================================================
// RPC 服务频道 —— 通过 ChannelServer/ChannelClient 传输
// ============================================================================

/** RPC 服务频道名。与 ServiceDescriptor.channelName 对应。 */
export const ServiceChannels = {
  File: "file",
  MediaPreview: "media-preview",
  System: "system",
  Terminal: "terminal",
  /** Git 服务 */
  Git: "git",
  /** Git checkpoint 服务 */
  GitCheckpoint: "git-checkpoint",
  Setting: "setting",
  /** 凭据管理（从 main IPC 迁移到 host RPC） */
  Credential: "credential",
  /** Computer Use Helper macOS 权限服务 */
  CuaPermission: "cua-permission",
  /** producer-owned PiP session presentation client */
  CuaPipSession: "cua-pip-session",
  /** 跨窗口广播 */
  Broadcast: "broadcast",
  /** ZCode task wrapper 服务 */
  ZCodeTask: "zcode-task",
  /** 窗口 Host 聚合 workspace/task 投影与列表写路由 */
  WindowController: "window-controller",
  /** ZCode Protocol agent 服务 */
  ZCodeAgent: "zcode-agent",
  /** ZCode session 应用服务 */
  ZCodeSession: "zcode-session",
  /** 会话分享发布、预览与 continuation API 编排 */
  ConversationShare: "conversation-share",
  /** 文件系统监视服务 */
  FileWatcher: "file-watcher",
  /** OAuth 认证服务 */
  OAuth: "oauth",
  /** 新 Provider Config 的设置读写 Facade */
  ProviderSettings: "provider-settings",
  /** 新 Provider Registry 的模型选择 Facade */
  ModelSelection: "model-selection",
  /** 远端 Environment 内部 Provider Provisioning target */
  ProviderProvisioningTarget: "provider-provisioning-target",
  /** 本地 usage 统计服务 */
  UsageStats: "usage-stats",
  /** Coding Plan 订阅购买服务 */
  CodingPlanSubscription: "coding-plan-subscription",
  ClientConfig: "client-config",
  /** ZCode 客户端场景配置服务 */
  ClientScenes: "client-scenes",
  /** Skills 管理服务 */
  Skills: "skills",
  /** SSH 远程 skills 同步服务 */
  SkillSync: "skill-sync",
  /** SSH 远程 MCP 同步服务 */
  McpSync: "mcp-sync",
  /** SSH 远程 plugin 同步服务 */
  PluginSync: "plugin-sync",
  /** 插件管理服务 */
  Plugins: "plugins",
  /** 设置页插件管理服务（UI 平台能力面收敛，不再直触 zcodeAgentService） */
  PluginManagement: "plugin-management",
  /** Subagents 管理服务 */
  Subagents: "subagents",
  /** Commands 管理服务 */
  Commands: "commands",
  /** Hooks 管理服务 */
  Hooks: "hooks",
  /** Memory 管理服务 */
  Memory: "memory",
  /** 首次启动设置同步服务 */
  SettingsSync: "settings-sync",
  /** 用户反馈工单服务 */
  Feedback: "feedback",
  /** Composer 附件在 host-local 与 remote runtime 之间的预传服务 */
  PromptAttachmentTransfer: "prompt-attachment-transfer",
  /** 闲时任务管理服务（与 automation 服务面独立） */
  OffPeakTask: "off-peak-task",
  /** Onboarding 完成记录服务（本地持久化，后续上传服务器） */
  OnboardingRecord: "onboarding-record",
  /** ZAICODE agent 定义管理服务（产品层，操作员可见） */
  ZaicodeAgents: "zaicode-agents",
  /** ZAICODE 任务队列服务（持久、操作员可见） */
  ZaicodeJobs: "zaicode-jobs",
  /** ZAICODE SAIHOME local statistics (local only, never sent anywhere) */
  ZaicodeStats: "zaicode-stats",
  /** ZAICODE A3 audit campaigns (T-66): generate ahead, work on demand. */
  ZaicodeAudits: "zaicode-audits",
  /** ZAICODE Audit Loop (T-289): one durable review/fix cycle chain per finished job. */
  ZaicodeAuditLoops: "zaicode-audit-loops",
  /** ZAICODE A3 Quick3 autopilot (T-427): the durable parent across audit iterations. */
  ZaicodeAuditAutopilots: "zaicode-audit-autopilots",
  /**
   * ZAICODE audit interaction journal (T-432): the durable record of questions a
   * workflow policy resolved without a human. The host guard asks it whether an
   * interaction was already answered, and the panel shows it as event history.
   */
  ZaicodeAuditInteractions: "zaicode-audit-interactions",
} as const;

export type ServiceChannelName = (typeof ServiceChannels)[keyof typeof ServiceChannels];

// ============================================================================
// 平台频道 —— 仅 Desktop main 进程能处理的操作（Electron IPC）
// ============================================================================

/** Electron IPC 频道名。仅在 preload ↔ main 之间使用。 */
export const PlatformChannels = {
  /** 打开系统目录选择框 */
  SelectDirectory: "zcode:select-directory",
  /** 打开系统文件选择框 */
  SelectFile: "zcode:select-file",
  /** 打开系统多文件选择框 */
  SelectFiles: "zcode:select-files",
  /** Renderer → Main：写入宿主 ~/.zcode 临时文本附件 */
  CreateTempTextAttachment: "zcode:create-temp-text-attachment",
  /** Renderer → Main：通过原生另存为对话框保存文件 */
  SaveFile: "zcode:save-file",
  /** T-640: Renderer → Main：把操作员的文件注册为项目 SAIPEN 收据（原始字节） */
  RegisterSaipenSource: "zcode:register-saipen-source",
  /** T-635: Renderer → Main：运行项目规范 collect 并返回机器可读终态 */
  CollectSaipenProducer: "zcode:collect-saipen-producer",
  WriteClipboardText: "zcode:write-clipboard-text",
  /** T-826: Renderer → Main: the browser's own paste into the focused field of the sender. */
  PasteIntoFocused: "zcode:paste-into-focused",
  /** Renderer → Main：把宿主上已存在的真实文件放进剪贴板作为原生文件投放 (T-477) */
  WriteClipboardFiles: "zcode:write-clipboard-files",
  /** Renderer → Main：用 Chromium 打印引擎把当前页面 print 媒体版面导出为 PDF */
  PrintToPdf: "zcode:print-to-pdf",
  /** Main → Renderer：转发远程连接过程日志 */
  RemoteConnectionLog: "zcode:remote-connection-log",
  /** Main → Renderer：远程 workspace session 已关闭 */
  RemoteSessionClosed: "zcode:remote-session-closed",
  /** 检查目录是否已在其他窗口打开，如果是则激活该窗口 */
  ActivateOrSetWorkspace: "zcode:activate-or-set-workspace",
  /** 建立 SSH 远程连接 */
  ConnectRemote: "zcode:connect-remote",
  /** 取消当前窗口正在进行中的远程连接 */
  CancelPendingRemoteConnection: "zcode:cancel-pending-remote-connection",
  /** Renderer → Main：绑定远程 logical session 的 canonical workspace context */
  BindRemoteWorkspaceSessionContext: "zcode:bind-remote-workspace-session-context",
  /** 释放当前窗口里的远程 session */
  DisposeRemoteSession: "zcode:dispose-remote-session",
  /** Renderer → Main：检查本机 Docker daemon 是否可用 */
  IsDockerAvailable: "zcode:is-docker-available",
  /** Renderer → Main：列出本机可用的 WSL 发行版 */
  ListWSLDistros: "zcode:list-wsl-distros",
  /** Renderer → Main：列出当前可连接的 Docker 容器 */
  ListDockerContainers: "zcode:list-docker-containers",
  /** Renderer → Main：列出 SSH config 里可用于快速填表的 alias */
  ListSSHConfigAliases: "zcode:list-ssh-config-aliases",
  /** Renderer → Main：从用户目录加载 CLI MCP 配置 */
  LoadMcpFromUserDirectory: "zcode:load-mcp-from-user-directory",
  /** Renderer → Main：保存 CLI MCP 配置到用户目录 */
  SaveMcpToUserDirectory: "zcode:save-mcp-to-user-directory",
  /** Renderer 日志转发到 main 进程统一存储 */
  Log: "zcode:log",
  /** Renderer → Main：同步当前窗口所有 tab 的 workspace 路径 */
  SyncWindowTabs: "zcode:sync-window-tabs",
  /** Renderer → Main：同步当前窗口的未读 task 数 */
  SyncWindowUnreadCount: "zcode:sync-window-unread-count",
  /** Renderer → Main：当前窗口 active task，只更新 Main 的临时焦点映射。 */
  SyncActiveTaskSession: "zcode:sync-active-task-session",
  /** Renderer → Main：同步 main 进程需即时感知的应用设置 */
  SyncAppSettings: "zcode:sync-app-settings",
  /** Renderer → Main：快捷键设置页录制态开关；true = main 暂时摘除可配置菜单 accelerator */
  SetShortcutRecordingActive: "zcode:set-shortcut-recording-active",
  /** Main → Renderer：聚焦到指定 workspace 路径的 tab */
  FocusTab: "zcode:focus-tab",
  /** Main → Renderer：菜单触发新建 tab */
  NewTab: "zcode:new-tab",
  /** Main → Renderer：菜单或快捷键请求关闭当前上下文 */
  CloseActiveContextRequest: "zcode:close-active-context-request",
  /** Main → Renderer：内置 webview 请求打开新的浏览器 tab */
  OpenBrowserUrl: "zcode:open-browser-url",
  /** Main → Renderer：agent 首次 browser 命令建好受控 view，通知 renderer 自动开 browser-use tab */
  BrowserViewReady: "zcode:browser-view-ready",
  /** Main → Renderer：agent 正在操作某个 browser-use tab，renderer 临时显示状态图标 */
  BrowserViewOperation: "zcode:browser-view-operation",
  /** Main → Renderer：browser visibility capability 显示/隐藏 IAB 右侧面板 */
  BrowserViewVisibility: "zcode:browser-view-visibility",
  /** Main → Renderer：Agent 设置/重置目标 tab viewport */
  BrowserViewViewportChanged: "zcode:browser-view-viewport-changed",
  /** Main → Renderer：截图前请求 owner renderer 准备后台 guest 合成表面。 */
  BrowserViewScreenshotSurfacePrepare: "zcode:browser-view-screenshot-surface-prepare",
  /** Renderer → Main：目标 guest 连续两个 animation frame 的 viewport 已稳定。 */
  BrowserViewScreenshotSurfaceReady: "zcode:browser-view-screenshot-surface-ready",
  /** Main → Renderer：截图结束或准备失败，释放临时后台合成层。 */
  BrowserViewScreenshotSurfaceRelease: "zcode:browser-view-screenshot-surface-release",
  /** Main → Renderer：agent close 命令 detach 受控 guest 后，通知 renderer 卸载对应 tab */
  BrowserViewCloseTab: "zcode:browser-view-close-tab",
  /** Main → Renderer：预算淘汰时卸载 guest，但保留 logical tab shell。 */
  BrowserViewSuspend: "zcode:browser-view-suspend",
  /** Main → Renderer：为 suspended shell 重新挂载 guest。 */
  BrowserViewRestore: "zcode:browser-view-restore",
  /** Main → Renderer：菜单触发新建任务 */
  NewTask: "zcode:new-task",
  /** Main → Renderer：菜单触发打开工作区 */
  OpenWorkspace: "zcode:open-workspace",
  /** Main → Renderer：deep link 直接打开指定本地工作区目录 */
  OpenWorkspacePath: "zcode:open-workspace-path",
  /** Main → Renderer：打开内置反馈对话框 */
  OpenFeedbackDialog: "zcode:open-feedback-dialog",
  /** Main → Renderer：打开我的工单面板 */
  OpenTicketsPanel: "zcode:open-tickets-panel",
  /** Main → Renderer：窗口全屏状态变化 */
  WindowFullscreenChanged: "zcode:window-fullscreen-changed",
  /** Renderer → Main：读取窗口最大化状态与系统原生圆角能力 */
  GetDesktopWindowChromeState: "zcode:get-desktop-window-chrome-state",
  /** Main → Renderer：窗口最大化状态与系统原生圆角能力变化 */
  DesktopWindowChromeStateChanged: "zcode:desktop-window-chrome-state-changed",
  /** Main → Renderer：原生窗口控制区安全边距变化 */
  WindowControlsOverlayChanged: "zcode:window-controls-overlay-changed",
  /** Preload → Main：preload 已同步读到当前窗口控制区安全边距 */
  WindowControlsOverlayReady: "zcode:window-controls-overlay-ready",
  /** 获取资源管理器快照（CPU / 内存，按基础服务、内置插件、社区插件归类） */
  GetResourceUsageSnapshot: "zcode:get-resource-usage-snapshot",
  SetResourceUsageSamplingActive: "zcode:set-resource-usage-sampling-active",
  /** 打开资源管理器窗口（其他窗口触发） */
  OpenResourceManager: "zcode:open-resource-manager",
  OpenDirectorLiveConsole: "zcode:open-director-live-console",
  /** 资源管理器「存储」tab：开始扫描本机 .zcode 占用（main 持有 StorageService，Worker 线程遍历） */
  StorageStartScan: "zcode:storage-start-scan",
  /** 资源管理器「存储」tab：取消扫描 */
  StorageCancelScan: "zcode:storage-cancel-scan",
  /** 资源管理器「存储」tab：读取最近一次快照 */
  StorageGetSnapshot: "zcode:storage-get-snapshot",
  /** 资源管理器「存储」tab：按类别清理 */
  StorageClean: "zcode:storage-clean",
  /** 资源管理器「存储」tab：在系统文件管理器中定位数据根内的路径 */
  StorageRevealPath: "zcode:storage-reveal-path",
  /** Main → 资源管理器 renderer：扫描进度快照推送 */
  StorageScanProgress: "zcode:storage-scan-progress",
  /** Renderer → Main：打开外部 URL（用于 OAuth 跳转浏览器） */
  OpenExternal: "zcode:open-external",
  /** Renderer → Main：查询当前语言下是否存在可用的用户社群入口 */
  CanOpenCommunity: "zcode:can-open-community",
  /** Renderer → Main：在系统文件管理器中打开路径 */
  OpenInFileManager: "zcode:open-in-file-manager",
  /** Renderer → Main：使用系统默认应用打开本地文件 */
  OpenExternalFile: "zcode:open-external-file",
  /** Renderer → Main：打开 ZCode Computer Use 权限引导 */
  OpenCuaPermissionOnboarding: "zcode:open-cua-permission-onboarding",
  /** Renderer → Main：取消当前 renderer 发起的一次权限引导 participant */
  CancelCuaPermissionOnboarding: "zcode:cancel-cua-permission-onboarding",
  /**
   * Renderer → Main：预热并缓存已验证的 Helper 路径 + bundle 指纹。
   * 必须在拖拽浮窗挂载时调用 —— dragstart 链路里不允许任何异步 I/O。
   */
  PrepareCuaHelperPermissionDrag: "zcode:prepare-cua-helper-permission-drag",
  /** Renderer → Main：把已验证的 Helper.app 同步拖出到 macOS 权限列表 */
  StartCuaHelperPermissionDrag: "zcode:start-cua-helper-permission-drag",
  /**
   * Renderer → Main：拖拽手势结束。
   * 拖完授权即完成，浮窗该让位（用户此时要看设置页和系统的重启提示）。必须等 dragend 而不是
   * 在 dragstart 里就收窗：startDrag 只是把 drag session 交给 OS，非阻塞，drag source
   * 立刻消失可能打断正在进行的拖拽。
   */
  NotifyCuaHelperPermissionDragEnded: "zcode:notify-cua-helper-permission-drag-ended",
  /** Renderer → Main：上报 OAuth state 用于 deep link 路由 */
  OAuthRegisterState: "zcode:oauth-register-state",
  /** Main → Renderer：转发 deep link URL */
  OAuthCallback: "zcode:oauth-callback",
  /** Main → Renderer：转发支付 deep link URL */
  PaymentCallback: "zcode:payment-callback",
  /** Main → Renderer：外部分享页请求导入 share code。 */
  ShareImport: "zcode:share-import",
  /** Renderer → Main：OAuth 回调已处理完成，可继续后置启动流程 */
  OAuthCallbackHandled: "zcode:oauth-callback-handled",
  /** Renderer → Main：renderer 已就绪，可接收缓存的 deep link */
  RendererReady: "zcode:renderer-ready",
  /** Renderer → Main：同步当前 renderer 的 telemetry 上下文 */
  SyncTelemetryContext: "zcode:sync-telemetry-context",
  /** Renderer → Main：通过统一 telemetry 层上报业务事件 */
  ReportTelemetryEvent: "zcode:report-telemetry-event",
  /** Renderer → Main：上报 ARMS 自定义事件 */
  ReportArmsCustomEvent: "zcode:report-arms-custom-event",
  /** Renderer → Main：读取 Renderer 用户操作 Trace 灰度配置。 */
  GetRendererActionTraceConfig: "zcode:get-renderer-action-trace-config",
  /** Main → Renderer：Renderer 用户操作 Trace 灰度配置变化。 */
  RendererActionTraceConfigChanged: "zcode:renderer-action-trace-config-changed",
  /** Renderer → Main：发送已结束的 ui_action batch。 */
  ReportRendererActionTraceBatch: "zcode:report-renderer-action-trace-batch",
  /** Renderer → Main：主窗口 renderer 每 60 秒的 heap 读数，单向 send，不需要回执。 */
  ReportRendererHeapSample: "zcode:report-renderer-heap-sample",
  ReportLocalTtftBatch: "zcode:report-local-ttft-batch",
  /** E2E preload → Main：读取 sendCustom 最终参数的内存 ring。 */
  ReadFinalArmsCustomEventsE2E: "zcode:e2e:read-final-arms-custom-events",
  /** E2E preload → Main：清空 sendCustom 最终参数的内存 ring。 */
  ClearFinalArmsCustomEventsE2E: "zcode:e2e:clear-final-arms-custom-events",
  /** E2E preload → Main：配置只针对目标 event name 的真实网络抑制。 */
  ConfigureFinalArmsCustomEventsE2E: "zcode:e2e:configure-final-arms-custom-events",
  /** Renderer → Main：触发任务完成/失败的系统通知 */
  ShowTaskNotification: "zcode:show-task-notification",
  /** Main → Preload：通知 renderer 播放任务通知提示音 */
  TaskNotificationSound: "zcode:task-notification-sound",
  /** Main → Preload：用户点击了系统通知，携带 taskId 让 renderer 跳转到对应任务 */
  TaskNotificationClick: "zcode:task-notification-click",
  /** Renderer → Main：导出日志（打包 ~/.zcode/v2 及外部 agent 日志为 zip 并在 Finder 中显示） */
  ExportLogs: "zcode:export-logs",
  /** Renderer → Main：截取当前窗口作为反馈附件 */
  CaptureWindowScreenshot: "zcode:capture-window-screenshot",
  /**
   * Renderer → Main：`<webview>` guest dom-ready 后上报 webContentsId，
   * main 用 BrowserGuestManager attach 该 guest（fire-and-forget）。CDP-on-guest pivot。
   */
  BrowserViewAttachGuest: "zcode:browser-view-attach-guest",
  /** Renderer → Main：重建 `<webview>` 前主动断开旧 guest 的 CDP。 */
  BrowserViewDetachGuest: "zcode:browser-view-detach-guest",
  /** Renderer → Main：用户显式关闭 Browser tab。 */
  BrowserViewCloseTabFromRenderer: "zcode:browser-view-close-tab-from-renderer",
  /** Renderer → Main：上报 Browser tab residency/display facts。 */
  BrowserViewReportResidency: "zcode:browser-view-report-residency",
  /** Renderer → Main：指定 generation 的 guest 已卸载。 */
  BrowserViewSuspendReady: "zcode:browser-view-suspend-ready",
  /** Renderer → Main：用户访问 suspended tab，请求恢复。 */
  BrowserViewEnsureResident: "zcode:browser-view-ensure-resident",
  /** Renderer → Main：读取 workspace/task 的持久化 logical shells。 */
  BrowserViewRestoreTabs: "zcode:browser-view-restore-tabs",
  /** Renderer → Main：自由尺寸拖拽/开关回写目标 guest viewport */
  BrowserViewUpdateViewport: "zcode:browser-view-update-viewport",
  /** Embedded Browser preload → Main：在网页原生 Dialog 创建前同步请求可信系统框。 */
  EmbeddedBrowserJavaScriptDialog: "zcode:embedded-browser-javascript-dialog",
  /** Renderer → Main：把自动发现的本机 Chrome Profile 数据一次性导入内置浏览器分区。 */
  ImportChromeBrowserData: "zcode:import-chrome-browser-data",
  /** Renderer → Main：清理内置浏览器缓存或全部站点数据。 */
  ClearEmbeddedBrowserData: "zcode:clear-embedded-browser-data",
  /** Main → Renderer：通知有新版本已下载完毕，可以重启安装 */
  UpdateReady: "zcode:update-ready",
  /** Main → Renderer：用户手动点击"检查更新"后的结果反馈（toast 用） */
  UpdateCheckResult: "zcode:update-check-result",
  /** Main → Renderer：自动更新持续状态变化（菜单 UI 用） */
  UpdateStateChanged: "zcode:update-state-changed",
  /** Renderer → Main：主动获取当前自动更新状态（菜单打开时补偿事件丢失） */
  GetUpdateState: "zcode:get-update-state",
  /** Renderer → Main：开始下载当前已发现的自动更新 */
  DownloadUpdate: "zcode:download-update",
  /** Renderer → Main：取消当前正在下载的自动更新 */
  CancelUpdateDownload: "zcode:cancel-update-download",
  /** Renderer → Main：打开独立自动更新窗口 */
  OpenUpdateStatusWindow: "zcode:open-update-status-window",
  /** Renderer → Main：读取自动更新偏好 */
  GetAutoUpdatePreferences: "zcode:get-auto-update-preferences",
  /** Renderer → Main：写入“自动下载并安装更新”偏好 */
  SetAutoDownloadAndInstallUpdates: "zcode:set-auto-download-and-install-updates",
  GetZaicodeLauncherPreferences: "zaicode:get-launcher-preferences",
  SetZaicodeAutoRestartOnCrash: "zaicode:set-auto-restart-on-crash",
  SetZaicodeSaimailWorkspace: "zaicode:set-saimail-workspace",
  /** Renderer → Main：运营者显式点击后，用 saimail-local init 在该目录创建 operator 邮箱 */
  InitZaicodeSaimailWorkspace: "zaicode:init-saimail-workspace",
  /** Renderer → Main：the SAIMAIL post office verdict (operator mailbox + agent desk + pairing), read-only */
  GetZaicodeSaimailPost: "zaicode:saimail-post-status",
  /** Renderer → Main：explicit click only — pair the agent desk with the operator mailbox, or send a test letter */
  RunZaicodeSaimailPost: "zaicode:saimail-post-run",
  /** Renderer → Main：list already-read letters (metadata only) for the widget's reopen list */
  ListZaicodeSaimailReadLetters: "zaicode:saimail-list-read-letters",
  /** Renderer → Main：explicit operator action only — decrypt one letter via the canonical open/reopen path */
  OpenZaicodeSaimailLetter: "zaicode:saimail-open-letter",
  /** Renderer → Main：像素级清晰渲染（100% 缩放 + 位图字体），下次启动生效 */
  GetZaicodePixelExact: "zaicode:get-pixel-exact",
  SetZaicodePixelExact: "zaicode:set-pixel-exact",
  /** Renderer → Main：ZAICODE start-up splash preferences (SRC-049): show the picture, use a custom one */
  GetZaicodeSplashPrefs: "zaicode:get-splash-prefs",
  SetZaicodeSplashPrefs: "zaicode:set-splash-prefs",
  /** Renderer → Main：ZAICODE full exit (SRC-049 hotkey): graceful quit, not hide-to-tray */
  ZaicodeQuitApp: "zaicode:quit-app",
  /** Renderer → Main：ProTrail over the whole desktop (SRC-062): the config to draw with, or null to stop */
  SetZaicodeProtrailGlobal: "zaicode:set-protrail-global",
  /** Renderer → Main：where the desktop-wide ProTrail stands (overlays, input source) */
  GetZaicodeProtrailGlobalStatus: "zaicode:get-protrail-global-status",
  /** Main → ProTrail overlay page (send)：config, monitor origin and mouse events */
  ZaicodeProtrailOverlayFeed: "zaicode:protrail-overlay-feed",
  /** Renderer → Main：where the customization folder is (T-126) */
  GetZaicodeCustomizationInfo: "zaicode:customization-info",
  /** Renderer → Main：the sounds in customization\sounds, with lengths */
  ListZaicodeCustomSounds: "zaicode:customization-list-sounds",
  /** Renderer → Main：the bytes of one sound inside customization\sounds */
  ReadZaicodeCustomSound: "zaicode:customization-read-sound",
  /** Renderer → Main：put a sound into customization\sounds (never overwrites a different file) */
  WriteZaicodeCustomSound: "zaicode:customization-write-sound",
  /** Renderer → Main：the preset files in customization\presets */
  ListZaicodeCustomPresets: "zaicode:customization-list-presets",
  ReadZaicodeCustomPreset: "zaicode:customization-read-preset",
  /** Renderer → Main：save a preset file into customization\presets (never overwrites a different file) */
  WriteZaicodeCustomPreset: "zaicode:customization-write-preset",
  /** Renderer → Main：open the customization folder, or show one file of it, in the file manager */
  OpenZaicodeCustomization: "zaicode:customization-open",
  /** Main → Renderer (send)：something changed inside the customization folder */
  ZaicodeCustomizationChanged: "zaicode:customization-changed",
  /** ZAICODE updates (T-134)：the workspace, the app, SAIPEN and SAIMAIL, each on its own (install/Update-ZAICODE.ps1) */
  GetZaicodeUpdates: "zaicode:updates-get",
  CheckZaicodeUpdates: "zaicode:updates-check",
  ApplyZaicodeUpdates: "zaicode:updates-apply",
  SetZaicodeUpdateAuto: "zaicode:updates-set-auto",
  RollbackZaicodeUpdate: "zaicode:updates-rollback",
  RunZaicodeDoctor: "zaicode:doctor-run",
  ExportZaicodeDiagnostics: "zaicode:diagnostics-export",
  GetZaicodePersona: "zaicode:persona-get",
  SetZaicodePersona: "zaicode:persona-set",
  ZaicodePersonaChanged: "zaicode:persona-changed",
  /** Main → Renderer (send)：the updates state changed (a check or an update started / finished) */
  ZaicodeUpdatesChanged: "zaicode:updates-changed",
  /** Renderer → Main：the shared LIMISAW quota snapshot, read-only (T-371) */
  GetZaicodeSharedLimits: "zaicode:shared-limits-get",
  /** Renderer → Main：dev 按钮，把当前界面设置快照写成随包默认值（源码树）+ userData 备份 */
  SaveZaicodeSettingsSnapshot: "zaicode:save-settings-snapshot",
  /** Renderer → Main：相对位移移动窗口 (用于右键拖拽) */
  MoveWindowBy: "zaicode:move-window-by",
  /** Renderer → Main：根据屏幕比例分片停靠窗口 (FancyZones) */
  SnapWindowZone: "zaicode:snap-window-zone",
  /** Renderer → Main：current window rectangle as fractions of its display work area (FancyZones presets) */
  GetWindowZone: "zaicode:get-window-zone",
  /** Renderer → Main (send)：right-button window drag phases; main follows the cursor itself */
  ZaicodeWindowDrag: "zaicode:window-drag",
  /** Renderer → Main：ZAICODE engines (subscriptions + quota) state */
  GetZaicodeEngines: "zaicode:get-engines",
  /** Renderer → Main：rediscover engines and read quota (all, or one account id) */
  RefreshZaicodeEngines: "zaicode:refresh-engines",
  /** Renderer → Main：spend one reset credit of a Codex account (T-130); only after the window asked in words */
  ConsumeZaicodeResetCredit: "zaicode:consume-reset-credit",
  /** Renderer → Main：engines settings (interval, hidden accounts, kick prompt, ...) */
  SetZaicodeEnginesConfig: "zaicode:set-engines-config",
  /** Main → Renderer：engines state changed (sweep progress / results) */
  ZaicodeEnginesChanged: "zaicode:engines-changed",
  /** Renderer → Main：open a worker CLI in its own PowerShell window */
  LaunchZaicodeExternalWorker: "zaicode:launch-external-worker",
  WriteZaicodePromptFile: "zaicode:write-prompt-file",
  /** Renderer → Main：every font family installed on this Windows machine */
  ListZaicodeSystemFonts: "zaicode:list-system-fonts",
  /** Renderer → Main：create the next free account home for a second Claude/Codex login */
  PrepareZaicodeEngineAccountHome: "zaicode:prepare-engine-account-home",
  /** Renderer → Main：register ZAICODE global hotkeys (Electron globalShortcut) */
  SetZaicodeGlobalHotkeys: "zaicode:set-global-hotkeys",
  /** Main → Renderer：a ZAICODE global hotkey was pressed (action id) */
  ZaicodeGlobalHotkey: "zaicode:global-hotkey",
  /** Renderer → Main：start ZAICODE with Windows (HKCU Run) */
  GetZaicodeStartWithWindows: "zaicode:get-start-with-windows",
  /** ZAICODE Router: one allow-listed call to the local 9router (CLI credential stays in main). */
  CallZaicodeRouter: "zaicode:call-router",
  GetZaicodeRouterInfo: "zaicode:get-router-info",
  StartZaicodeRouter: "zaicode:start-router",
  OpenZaicodeRouterDashboard: "zaicode:open-router-dashboard",
  RunZaicodeRouterExtraUpdate: "zaicode:run-router-extra-update",
  /** Renderer → Main: this machine's 9router_extra apply-update.ps1, or null to clear it. */
  SetZaicodeRouterExtraUpdate: "zaicode:set-router-extra-update",
  /** ZAICODE read model: SAIPEN's own projection (`saipen status --json`) for one project. */
  GetZaicodeSaipenProjection: "zaicode:get-saipen-projection",
  /** T-815: the SAIPEN switch per project and session; main owns the file and tells every window. */
  GetZaicodeSaipenSwitch: "zaicode:get-saipen-switch",
  ChangeZaicodeSaipenSwitch: "zaicode:change-saipen-switch",
  ZaicodeSaipenSwitchChanged: "zaicode:saipen-switch-changed",
  /** T-815: what is inside a project's `.saipen/`, and moving it to the Recycle Bin. */
  InspectZaicodeSaipenFolder: "zaicode:inspect-saipen-folder",
  TrashZaicodeSaipenFolder: "zaicode:trash-saipen-folder",
  /** ZAICODE: a native Windows notification (title + body); a click focuses the window. */
  ShowZaicodeNotification: "zaicode:show-notification",
  /** ZAICODE zero-setup router (T-46): host status/mode, bootstrap, Autotroubleshoot, free-model scan, free keys. */
  GetZaicodeRouterHost: "zaicode:router-host",
  SetZaicodeRouterMode: "zaicode:router-set-mode",
  BootstrapZaicodeRouter: "zaicode:router-bootstrap",
  TroubleshootZaicodeRouter: "zaicode:router-troubleshoot",
  ScanZaicodeFreeModels: "zaicode:router-scan-free",
  CheckZaicodeRouterModels: "zaicode:router-check-models",
  GetZaicodeFreeScanInfo: "zaicode:router-scan-info",
  AddZaicodeFreeKey: "zaicode:router-add-free-key",
  GetZaicodeSubscriptionProxy: "zaicode:account-proxy",
  SetZaicodeStartWithWindows: "zaicode:set-start-with-windows",
  /** Renderer → Main：查询桌面端正在运行的会话数量 */
  GetDesktopSessionActivity: "zcode:get-desktop-session-activity",
  /** Renderer → Main：读取当前窗口页面缩放档位 */
  GetDesktopZoomLevel: "zcode:get-desktop-zoom-level",
  /** Main → Renderer：当前窗口页面缩放档位变化 */
  DesktopZoomLevelChanged: "zcode:desktop-zoom-level-changed",
  /** Renderer → Main：读取开发态 stdio tap proxy 开关状态 */
  GetZCodeStdioTapDevState: "zcode:get-zcode-stdio-tap-dev-state",
  /** Main → Renderer：本地 setting.json 已由 main 进程更新 */
  SettingsChanged: "zcode:settings-changed",
  /** Main → Renderer：应用语言已切换 */
  ApplicationLocaleChanged: "zcode:application-locale-changed",
  /** Renderer → Main：读取宿主系统语言 */
  GetSystemLocale: "zcode:get-system-locale",
  /** Main → Renderer：更新安装后的版本说明 */
  PostUpdateReleaseNotes: "zcode:post-update-release-notes",
  /** Renderer → Main：确认版本说明已读 */
  AcknowledgePostUpdateReleaseNotes: "zcode:ack-post-update-release-notes",
  /** Renderer → Main：跳过当前已发现的自动更新版本 */
  SkipUpdateVersion: "zcode:skip-update-version",
  /** Renderer → Main：用户确认重启安装更新 */
  QuitAndInstallUpdate: "zcode:quit-and-install-update",
  /** Renderer → Main：获取系统中已安装的编辑器/终端列表（含图标） */
  GetInstalledEditors: "zcode:get-installed-editors",
  /** Renderer → Main：按 bundle id 获取系统应用图标 */
  GetApplicationIcon: "zcode:get-application-icon",
  /** Renderer → Main：用指定编辑器打开路径 */
  OpenInEditor: "zcode:open-in-editor",
  /** Renderer → Main：执行桌面窗口级命令 */
  ExecuteDesktopCommand: "zcode:execute-desktop-command",
  /** Renderer → Main：同步应用菜单语言，用于重建原生菜单 */
  SetApplicationLocale: "zcode:set-application-locale",
  /** Renderer → Main：同步标题栏亮暗色，用于原生窗口控制按钮配色 */
  SetTitleBarTheme: "zcode:set-title-bar-theme",
  /** Renderer → Main：迁移旧版 Common MCP 配置 */
  MigrateLegacyCommonMcp: "zcode:migrate-legacy-common-mcp",
  /** Renderer → Main：获取当前设备的稳定标识符（deviceMid） */
  GetDeviceId: "zcode:get-device-id",
  /** Renderer → Main：申请主机执行租约（Host-owned，原子 compare-and-admit） */
  AcquireHostExecutionLease: "zaicode:acquire-host-execution-lease",
  /** Renderer → Main：释放主机执行租约（须带匹配 fencing token） */
  ReleaseHostExecutionLease: "zaicode:release-host-execution-lease",
  /** Renderer → Main：标记主机执行已被 Host 接受（延长租约，进入 accepted） */
  MarkHostExecutionAccepted: "zaicode:mark-host-execution-accepted",
  /**
   * Renderer → Main：执行器报告该租约已真正开始执行（accepted → executing）。
   * 与发送确认不同，执行中的租约不会因渲染器侧过期而被抢占。
   */
  MarkHostExecutionRunning: "zaicode:mark-host-execution-running",
  /**
   * Renderer → Main：执行器报告权威终态（executing → terminal）。只有租约
   * 持有者本人可以结算，且结算必须与执行身份一致。
   */
  SettleHostExecutionLease: "zaicode:settle-host-execution-lease",
  /** Main → Renderer：租约状态变更推送（settled/reconciled/released/expired） */
  HostExecutionLeaseChanged: "zaicode:host-execution-lease-changed",
  /** Renderer → Main：上报一次失败，由 Host 排定重试截止时间（持久） */
  ReportHostRetryFailure: "zaicode:report-host-retry-failure",
  /** Renderer → Main：认领已到期的重试（同一集只有一个认领者） */
  ClaimHostRetryEpisode: "zaicode:claim-host-retry-episode",
  /** Renderer → Main：重试产生权威终态 */
  SettleHostRetryEpisode: "zaicode:settle-host-retry-episode",
  /** Renderer → Main：用户停止或关闭 AutoRetry，取消该重试 */
  CancelHostRetryEpisode: "zaicode:cancel-host-retry-episode",
  /** Renderer → Main：读取 Host 持有的重试视图（下一次尝试/原因/截止） */
  GetHostRetryEpisodes: "zaicode:get-host-retry-episodes",
  /** Renderer → Main：读取 Host 持久化的目标预算账本（T-661 §12） */
  ReadHostGoalBudget: "zaicode:read-host-goal-budget",
  /** Renderer → Main：提交目标预算账本（花费不可回退，除非显式重置） */
  WriteHostGoalBudget: "zaicode:write-host-goal-budget",
  /** Main → Renderer：重试到期，渲染层此时才可派发 */
  HostRetryDue: "zaicode:host-retry-due",
  /** Renderer → Main：读取 Host 拥有的执行生命周期（会话/尝试/状态/结算） */
  GetHostExecutionLifecycle: "zaicode:get-host-execution-lifecycle",
  /** Main → Renderer：某次执行的权威生命周期变更 */
  HostExecutionLifecycleChanged: "zaicode:host-execution-lifecycle-changed",
  /** Renderer → Main：读取 Host 拥有的扫描节拍（下一次到期时间） */
  GetHostSweepState: "zaicode:get-host-sweep-state",
  /** Main → Renderer：Host 到期的扫描节拍，渲染层此时才执行 sweep */
  HostSweepDue: "zaicode:host-sweep-due",
} as const;

export type PlatformChannelName = (typeof PlatformChannels)[keyof typeof PlatformChannels];

// ============================================================================
// 内置 WebView 频道 —— 固定 guest preload ↔ embedder renderer
// ============================================================================

/** Electron `<webview>` 的 `sendToHost` / `ipc-message` 频道，不经过 main process。 */
export const EmbeddedBrowserWebviewChannels = {
  /** Guest 无法继续消费某方向的滚动时，把二维 delta 转交自由尺寸画布。 */
  WheelBoundary: "zcode:embedded-browser-wheel-boundary",
} as const;

export interface EmbeddedBrowserWheelBoundaryPayload {
  deltaX: number;
  deltaY: number;
}

// ============================================================================
// Coding Plan WebView 频道 —— 官网页 preload ↔ App renderer
// ============================================================================

/**
 * Electron `<webview>`（partition=persist:zcode-coding-plan）的 `sendToHost` / `ipc-message` 频道。
 * 官网页通过 preload 注入的 window.zcodeBridge 调用，不经过 main process。
 */
export const CodingPlanWebviewChannels = {
  /** 官网页购买成功后通知 App 刷新 entitlements 并关闭 webview。 */
  PurchaseComplete: "zcode:coding-plan-purchase-complete",
} as const;

/** 购买完成回传 payload。provider 与官网 CodingPlanProvider / auth-ready 事件 detail.provider 同构。 */
export interface CodingPlanPurchaseCompletePayload {
  provider: "zai" | "bigmodel";
  /** 客户端时间戳，用于 App 侧去重/日志，不参与判等。 */
  timestamp: number;
}

/**
 * 官网页 window.__zcodeLang__ 的取值，与 App IntlProvider 的 Locale 一致。
 * App locale 变化时通过 executeJavaScript 重写此变量并派发 lang-change 事件。
 */
export type CodingPlanWebviewLocale = "zh-CN" | "en-US";

/**
 * 官网页 lang-change 事件 detail。App 用 executeJavaScript 在 main world 派发
 * `zcode-coding-plan-lang-change` CustomEvent，website 侧（zcodeBridge.onLangChange 或
 * 直接 window.addEventListener）订阅后切换 copy。
 */
export interface CodingPlanWebviewLangChangeDetail {
  locale: CodingPlanWebviewLocale;
}

// ============================================================================
// 内部传输频道 —— 框架级别的通信
// ============================================================================
/** 内部传输频道。用于 MessagePort 转发等框架级通信。 */
export const InternalChannels = {
  DatabaseStartupState: "zcode:database-startup-state",
  DatabaseStartupControl: "zcode:database-startup-control",
  /** main → renderer 转发 MessagePort（通过 webContents.postMessage） */
  ServicePort: "zcode:service-port",
  /** main → Director Live Console renderer：Host 连接状态与重连代际通知 */
  DirectorHostStatus: "zcode:director-host-status",
  /** main → Director Live Console renderer：调用方指定的 canonical workspace 选择 */
  DirectorSelection: "zcode:director-selection",
  /** main → renderer 转发窗口 Host 的 scoped MessagePort */
  ScopedServicePort: "zcode:scoped-service-port",
  /** renderer → main：scoped MessagePort 已注册，可安全切换 attachment */
  ScopedServicePortReady: "zcode:scoped-service-port-ready",
  /** preload → renderer：主进程已确认系统通知展示，renderer 可播放提示音 */
  TaskNotificationSound: "zcode:task-notification-sound",
  /**
   * preload → main（同步）：本机私有设置文档。preload 在 contextBridge 建立前读取一次，
   * renderer 因此能在首个 React 渲染前解析偏好；私有值从不进入仓库或安装包。
   */
  ZaicodePrivateSettings: "zcode:zaicode-private-settings",
} as const;

/** @deprecated `/ws` 已忽略该头；保留常量仅供旧客户端兼容。 */
export const ZCODE_RPC_CLIENT_MODE_HEADER = "x-zcode-rpc-client-mode";
/** desktop 先经受保护 HTTP endpoint 申请，再在 `/ws/host` 握手时一次性消费。 */
export const ZCODE_RPC_HOST_CAPABILITY_HEADER = "x-zcode-rpc-host-capability";

// ============================================================================
// 进程间消息类型 —— main ↔ host process 之间的 postMessage
// ============================================================================

/** main → host process 的初始化消息类型 */
export const HostMessageTypes = {
  DatabaseStartupControl: "database-startup-control",
  /** 初始化本地服务 */
  InitLocal: "init-local",
  /** main → window Host：在当前窗口建立一个远程 logical session */
  ConnectRemoteWorkspace: "connect-remote-workspace",
  /** main → window Host：取消尚未完成的远程连接 */
  CancelRemoteWorkspaceConnect: "cancel-remote-workspace-connect",
  /** main → window Host：为 logical session 绑定 canonical workspace 身份 */
  BindRemoteWorkspaceContext: "bind-remote-workspace-context",
  /** main → window Host：释放一个远程 logical session */
  DisposeRemoteWorkspaceSession: "dispose-remote-workspace-session",
  /** main → host：复用现有服务，对新的 RPC MessagePort 暴露服务 */
  AttachServicePort: "attach-service-port",
  /** main → host：精确释放一个 RPC MessagePort attachment */
  DetachServicePort: "detach-service-port",
  /** 窗口关闭，清理资源 */
  Dispose: "dispose",
  /** 广播消息中转 */
  Broadcast: "broadcast",
  /** main → host：跨窗口原子 claim 结果 */
  BroadcastClaimResult: "broadcast-claim-result",
  /** main → host：task realtime invalidation delivery */
  TaskRealtimeDeliver: "task-realtime-deliver",
  /** main → host：task run lease acquire result */
  TaskRunLeaseResult: "task-run-lease-result",
  /** main → host：deliver owner-only task command */
  TaskOwnerCommandDeliver: "task-owner-command-deliver",
  /** main → host：deliver owner command result to requester */
  TaskOwnerCommandResult: "task-owner-command-result",
  /** main → host：把 session message 投递到该 host 管理的目标 session */
  SessionMessageDeliver: "session-message-deliver",
  /** main → host：把 session message 投递结果回写到源 session */
  SessionMessageDeliveryResult: "session-message-delivery-result",
  /** main → host：反馈日志归档创建结果 */
  FeedbackLogArchiveResult: "feedback-log-archive-result",
  /** main → host：定时任务到点派发；会话内 cron 复用 targetTaskId，历史未绑定任务才建 session */
  CronRun: "cron-run",
  /** main → host：闲时任务派发；首跑 createTask 新建 session，续跑带 conversationId/sessionId resume */
  OffPeakRun: "off-peak-run",
  /** main → host：browser-use 命令执行结果（CDP 执行完回传，按 requestId 关联） */
  BrowserExecuteResult: "browser-execute-result",
  /** main → host：本地视频 canonical path 授权结果 */
  LocalMediaPreviewPathAuthorizeResult: "local-media-preview-path-authorize-result",
  /** Main → Host：全局前台 ZCode 窗口派生的 producer focus fact。 */
  CuaPipFocusChanged: "cua-pip-focus-changed",
  /** main → host：要求 Host 现读本地 Source，并同步指定 Remote Environment。 */
  ProviderProvisioningExecute: "provider-provisioning-execute",
  /** main → host：从现在起观察该会话的下一次真实运行，起止各报一次（SRC-373/T-521）。 */
  SessionExecutionWatch: "session-execution-watch",
  /** main → host：资源管理器请求 Host 采样其后代进程（Agent / MCP / 终端）的 CPU 与内存 */
  ResourceUsageSnapshotRequest: "resource-usage-snapshot-request",
  ResourceUsageSnapshotCancel: "resource-usage-snapshot-cancel",
} as const;

/** host process → main process 的反馈消息类型 */
export const HostResponseTypes = {
  DatabaseStartupState: "database-startup-state",
  /** window Host → main：按 requestId 上报远程连接过程日志 */
  RemoteWorkspaceConnectionLog: "remote-workspace-connection-log",
  /** window Host → main：远程 logical session 已建立 */
  RemoteWorkspaceConnected: "remote-workspace-connected",
  /** window Host → main：远程 logical session 建立失败 */
  RemoteWorkspaceConnectFailed: "remote-workspace-connect-failed",
  /** window Host → main：已连接的远程 logical session 关闭 */
  RemoteWorkspaceClosed: "remote-workspace-closed",
  /** host 进程日志上报 */
  Log: "log",
  /** host 内拉起新的 agent 子进程 */
  AgentProcessSpawned: "agent-process-spawned",
  /** host 内 agent runtime 首次通过模型执行门禁 */
  AgentProcessReady: "agent-process-ready",
  /** host 内的 agent 子进程退出 */
  AgentProcessExited: "agent-process-exited",
  /** host 内的 agent 子进程启动失败 */
  AgentProcessError: "agent-process-error",
  AgentProcessException: "agent-process-exception",
  /** host → main：CLI 进程内自采样的 CPU / RSS */
  AgentResourceSample: "agent-resource-sample",
  /** host → main：Host 进程自身每 60 秒自采的 CPU / RSS / heap（资源遥测 host 角色的 heap 来源） */
  HostResourceSample: "host-resource-sample",
  /** host → main：CLI 内 MCP 进程生命周期与内存遥测 */
  McpTelemetry: "mcp-telemetry",
  McpResourceSamples: "mcp-resource-samples",
  ToolExecResource: "tool-exec-resource",
  /** 自动化 Host 首次输入 accepted 后报告新建 Session。 */
  SessionCreateTelemetry: "session-create-telemetry",
  /** host → main：资源管理器采样结果（按 requestId 关联） */
  ResourceUsageSnapshotResult: "resource-usage-snapshot-result",
  /** host 内当前正在执行 prompt 的 agent session 数量变化 */
  AgentRunningTaskCountChanged: "agent-running-task-count-changed",
  /** host 内指定 workspace 当前仍未 terminal 的 task 数量变化 */
  WorkspaceRunningTaskCountChanged: "workspace-running-task-count-changed",
  /** host → main：Windows desktop-local CUA turn 的操作提示状态 */
  CuaOperationState: "cua-operation-state",
  /** host → main：workspace generation 已可安全 attach */
  RemoteWorkspaceAcquired: "remote-workspace-acquired",
  /** 广播消息 */
  Broadcast: "broadcast",
  /** host → main：申请跨窗口原子 claim */
  BroadcastClaimRequest: "broadcast-claim-request",
  /** host → main：把临时 claim reservation 提交为永久 claim */
  BroadcastClaimCommit: "broadcast-claim-commit",
  /** host → main：按 token 释放尚未提交的 claim reservation */
  BroadcastClaimRelease: "broadcast-claim-release",
  /** host → main：发布 task realtime invalidation */
  TaskRealtimePublish: "task-realtime-publish",
  /** host → main：发布 task stream mirror op */
  TaskStreamOpPublish: "task-stream-op-publish",
  /** host → main：申请 task run lease */
  TaskRunLeaseAcquire: "task-run-lease-acquire",
  /** host → main：释放 task run lease */
  TaskRunLeaseRelease: "task-run-lease-release",
  /** host → main：observer 请求 owner 执行 task command */
  TaskOwnerCommandRequest: "task-owner-command-request",
  /** host → main：owner 返回 task command result */
  TaskOwnerCommandResult: "task-owner-command-result",
  /** host → main：Agent 请求向另一个 session 发送消息 */
  SessionMessageSendRequested: "session-message-send-requested",
  /** host → main：声明一个 ZCode Agent session 当前归属该 host */
  SessionRouteAnnounce: "session-route-announce",
  /** host → main：目标 host 完成本地 session message 投递 */
  SessionMessageDeliverResult: "session-message-deliver-result",
  /** host → main：请求 main 复用导出日志逻辑创建反馈日志归档 */
  FeedbackLogArchiveRequest: "feedback-log-archive-request",
  /** host → main：定时任务派发结果（成功回填 taskId/sessionId，失败带 transient/permanent） */
  CronRunResult: "cron-run-result",
  /** host → main：闲时任务派发结果（成功回填 conversationId/sessionId，失败带 transient/permanent） */
  OffPeakRunResult: "off-peak-run-result",
  /** host → main：manual run 已落库，请立即唤醒 scheduler 认领派发 */
  CronSchedulerWakeRequest: "cron-scheduler-wake-request",
  /** host → main：闲时任务翻 schedulable，请立即唤醒 scheduler 认领派发（与 cron 消息独立） */
  OffPeakSchedulerWakeRequest: "off-peak-scheduler-wake-request",
  /** host → main：执行一条 browser-use 命令（main 用 WebContentsView+CDP 执行，按 requestId 关联） */
  BrowserExecuteRequest: "browser-execute-request",
  /** host → main：请求授权 Agent 已精确校验的本地视频路径 */
  LocalMediaPreviewPathAuthorizeRequest: "local-media-preview-path-authorize-request",
  /** host → main：RPC 网络遥测批次（channel.command 成功率/耗时） */
  NetworkTelemetryBatch: "network-telemetry-batch",
  /** host → main：本地 Provisioning Source 成功持久化。 */
  ProviderProvisioningSourceChanged: "provider-provisioning-source-changed",
  /** host → main：一次 Remote Environment 同步执行完毕。 */
  ProviderProvisioningExecutionResult: "provider-provisioning-execution-result",
  /** host → main：被观察会话的真实运行已开始或已收口（SRC-373/T-521）。 */
  SessionExecutionObserved: "session-execution-observed",
} as const;

// ============================================================================
// 平台频道类型映射 —— request/response 类型安全
// ============================================================================

/** 平台频道的请求/响应类型映射 */
export interface PlatformChannelMap {
  [PlatformChannels.SelectDirectory]: {
    request: void;
    response: string | null;
  };
  [PlatformChannels.SelectFile]: {
    request: void;
    response: string | null;
  };
  [PlatformChannels.SelectFiles]: {
    request: void;
    response: string[];
  };
  [PlatformChannels.CreateTempTextAttachment]: {
    request: CreateTempTextAttachmentRequest;
    response: CreateTempTextAttachmentResult;
  };
  [PlatformChannels.SaveFile]: {
    request: SaveFileRequest;
    response: SaveFileResult;
  };
  [PlatformChannels.RegisterSaipenSource]: {
    request: RegisterSaipenSourceRequest;
    response: RegisterSaipenSourceResult;
  };
  [PlatformChannels.CollectSaipenProducer]: {
    request: CollectSaipenProducerRequest;
    response: CollectSaipenProducerResult;
  };
  [PlatformChannels.WriteClipboardText]: {
    request: string;
    response: void;
  };
  [PlatformChannels.PasteIntoFocused]: {
    request: void;
    response: void;
  };
  [PlatformChannels.WriteClipboardFiles]: {
    request: string[];
    response: WriteClipboardFilesResult;
  };
  [PlatformChannels.PrintToPdf]: {
    request: void;
    response: PrintPageToPdfResult;
  };
  [PlatformChannels.RemoteConnectionLog]: {
    request: {
      label: string;
      requestId?: string;
      sessionId?: string;
      level: "info" | "warn" | "error";
      source: string;
      message: string;
      timestamp: string;
    };
    response: void;
  };
  [PlatformChannels.RemoteSessionClosed]: {
    request: RemoteSessionClosedEvent;
    response: void;
  };
  [PlatformChannels.ActivateOrSetWorkspace]: {
    request: string;
    response: { activated: boolean };
  };
  [PlatformChannels.OpenWorkspacePath]: {
    request: string;
    response: void;
  };
  [PlatformChannels.ConnectRemote]: {
    request: ConnectRemoteRequest;
    response: { success: boolean; error?: string; sessionId?: string };
  };
  [PlatformChannels.CancelPendingRemoteConnection]: {
    request: CancelPendingRemoteConnectionRequest;
    response: void;
  };
  [PlatformChannels.BindRemoteWorkspaceSessionContext]: {
    request: BindRemoteWorkspaceSessionContextRequest;
    response: void;
  };
  [PlatformChannels.DisposeRemoteSession]: {
    request: string;
    response: void;
  };
  [PlatformChannels.IsDockerAvailable]: {
    request: void;
    response: boolean;
  };
  [PlatformChannels.ListWSLDistros]: {
    request: void;
    response: WSLDistro[];
  };
  [PlatformChannels.ListDockerContainers]: {
    request: void;
    response: DockerContainerInfo[];
  };
  [PlatformChannels.ListSSHConfigAliases]: {
    request: void;
    response: SSHConfigAliasOption[];
  };
  [PlatformChannels.LoadMcpFromUserDirectory]: {
    request: LoadCliMcpFromUserDirectoryRequest;
    response: LoadCliMcpFromUserDirectoryResult;
  };
  [PlatformChannels.SaveMcpToUserDirectory]: {
    request: SaveCliMcpToUserDirectoryRequest;
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.MigrateLegacyCommonMcp]: {
    request: MigrateLegacyCommonMcpRequest;
    response: MigrateLegacyCommonMcpResult;
  };
  [PlatformChannels.Log]: {
    request: { level: "info" | "warn" | "error"; args: unknown[] };
    response: void;
  };
  [PlatformChannels.SyncWindowUnreadCount]: {
    request: number;
    response: void;
  };
  [PlatformChannels.SyncAppSettings]: {
    request: Partial<AppSettings>;
    response: void;
  };
  [PlatformChannels.GetResourceUsageSnapshot]: {
    request: void;
    response: ResourceUsageSnapshot;
  };
  [PlatformChannels.SetResourceUsageSamplingActive]: {
    request: boolean;
    response: void;
  };
  [PlatformChannels.OpenDirectorLiveConsole]: {
    request: void;
    response: void;
  };
  [PlatformChannels.StorageStartScan]: {
    request: void;
    response: { jobId: string };
  };
  [PlatformChannels.StorageCancelScan]: {
    request: string;
    response: void;
  };
  [PlatformChannels.StorageGetSnapshot]: {
    request: void;
    response: StorageUsageSnapshot | null;
  };
  [PlatformChannels.StorageClean]: {
    request: StorageCleanRequest;
    response: StorageCleanResult;
  };
  [PlatformChannels.StorageRevealPath]: {
    request: string;
    response: void;
  };
  [PlatformChannels.OpenExternal]: {
    request: string;
    response: void;
  };
  [PlatformChannels.OpenBrowserUrl]: {
    request: EmbeddedBrowserOpenUrlRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewReady]: {
    request: {
      workspaceKey: string;
      remoteSessionId?: string;
      sessionId: string;
      tabId: string;
      browserId: string;
      browserGeneration: number;
    };
    response: void;
  };
  [PlatformChannels.BrowserViewVisibility]: {
    request: {
      visible: boolean;
      workspaceKey: string;
      remoteSessionId: string | undefined;
      sessionId: string;
      tabId?: string;
      browserId: string;
      browserGeneration: number;
    };
    response: void;
  };
  [PlatformChannels.BrowserViewViewportChanged]: {
    request: BrowserViewViewportChangedPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewScreenshotSurfacePrepare]: {
    request: BrowserViewScreenshotSurfacePreparePayload;
    response: void;
  };
  [PlatformChannels.BrowserViewScreenshotSurfaceReady]: {
    request: BrowserViewScreenshotSurfaceReadyPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewScreenshotSurfaceRelease]: {
    request: BrowserViewScreenshotSurfaceReleasePayload;
    response: void;
  };
  [PlatformChannels.BrowserViewCloseTab]: {
    request: BrowserViewCloseTabNotification;
    response: void;
  };
  [PlatformChannels.BrowserViewSuspend]: {
    request: BrowserViewResidencyTransitionPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewRestore]: {
    request: BrowserViewResidencyTransitionPayload;
    response: void;
  };
  [PlatformChannels.CanOpenCommunity]: {
    request: Locale;
    response: boolean;
  };
  [PlatformChannels.OpenInFileManager]: {
    request: string;
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.OpenExternalFile]: {
    request: string;
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.OpenCuaPermissionOnboarding]: {
    request: OpenCuaPermissionOnboardingOptions | undefined;
    response: CuaAccessibilitySettingsResult;
  };
  [PlatformChannels.PrepareCuaHelperPermissionDrag]: {
    request: undefined;
    response: PrepareCuaHelperPermissionDragResult;
  };
  // 单向 send（不是 invoke）：dragstart 必须同步发起，等不了 invoke 的往返。
  [PlatformChannels.StartCuaHelperPermissionDrag]: {
    request: undefined;
    response: void;
  };
  [PlatformChannels.NotifyCuaHelperPermissionDragEnded]: {
    request: undefined;
    response: void;
  };
  [PlatformChannels.CancelCuaPermissionOnboarding]: {
    request: { operationId: string };
    response: void;
  };
  [PlatformChannels.OAuthRegisterState]: {
    request: OAuthStateRegistration;
    response: void;
  };
  [PlatformChannels.OAuthCallback]: {
    request: string;
    response: void;
  };
  [PlatformChannels.PaymentCallback]: {
    request: string;
    response: void;
  };
  [PlatformChannels.ShareImport]: {
    request: { shareCode: string };
    response: void;
  };
  [PlatformChannels.OAuthCallbackHandled]: {
    request: void;
    response: void;
  };
  [PlatformChannels.RendererReady]: {
    request: void;
    response: void;
  };
  [PlatformChannels.SyncTelemetryContext]: {
    request: TelemetryRendererContext;
    response: void;
  };
  [PlatformChannels.ReportTelemetryEvent]: {
    request: RendererTelemetryEventPayload;
    response: void;
  };
  [PlatformChannels.ReportArmsCustomEvent]: {
    request: ArmsCustomEventPayload;
    response: void;
  };
  [PlatformChannels.GetRendererActionTraceConfig]: {
    request: void;
    response: RendererActionTraceConfigV1;
  };
  [PlatformChannels.RendererActionTraceConfigChanged]: {
    request: RendererActionTraceConfigV1;
    response: void;
  };
  [PlatformChannels.ReportRendererActionTraceBatch]: {
    request: RendererActionTraceBatchV1;
    response: void;
  };
  // 单向 send（不是 invoke）：60 秒一条的旁路遥测样本，renderer 不等 main 回执。
  [PlatformChannels.ReportRendererHeapSample]: {
    request: RendererHeapSample;
    response: void;
  };
  [PlatformChannels.ReadFinalArmsCustomEventsE2E]: {
    request: void;
    response: FinalArmsCustomEventE2EEntry[];
  };
  [PlatformChannels.ClearFinalArmsCustomEventsE2E]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ConfigureFinalArmsCustomEventsE2E]: {
    request: ConfigureFinalArmsCustomEventE2ERequest;
    response: void;
  };
  [PlatformChannels.ShowTaskNotification]: {
    request: TaskNotificationPayload;
    response: void;
  };
  [PlatformChannels.TaskNotificationSound]: {
    request: void;
    response: void;
  };
  [PlatformChannels.TaskNotificationClick]: {
    request: string;
    response: void;
  };
  [PlatformChannels.WindowFullscreenChanged]: {
    request: boolean;
    response: void;
  };
  [PlatformChannels.GetDesktopWindowChromeState]: {
    request: void;
    response: DesktopWindowChromeState;
  };
  [PlatformChannels.DesktopWindowChromeStateChanged]: {
    request: DesktopWindowChromeState;
    response: void;
  };
  [PlatformChannels.WindowControlsOverlayChanged]: {
    request: WindowControlsOverlayMetrics;
    response: void;
  };
  [PlatformChannels.WindowControlsOverlayReady]: {
    request: WindowControlsOverlayReadyPayload;
    response: void;
  };
  [PlatformChannels.ExportLogs]: {
    request: void;
    response: { success: boolean; path?: string; error?: string };
  };
  [PlatformChannels.CaptureWindowScreenshot]: {
    request: void;
    response: {
      dataBase64: string;
      filename: string;
      contentType: string;
      size: number;
    } | null;
  };
  // CDP-on-guest pivot：renderer `<webview>` 上报 guest webContentsId → main attach。
  [PlatformChannels.BrowserViewAttachGuest]: {
    request: {
      key: string;
      webContentsId: number;
      active?: boolean;
      workspaceKey?: string;
      remoteSessionId?: string;
      sessionId?: string;
      residencyGeneration?: number;
    };
    response: void;
  };
  [PlatformChannels.BrowserViewDetachGuest]: {
    request: { key: string; webContentsId: number };
    response: boolean;
  };
  [PlatformChannels.BrowserViewCloseTabFromRenderer]: {
    request: BrowserViewCloseTabRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewReportResidency]: {
    request: BrowserViewResidencyReportPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewSuspendReady]: {
    request: { tabId: string; generation: number };
    response: void;
  };
  [PlatformChannels.BrowserViewEnsureResident]: {
    request: BrowserViewCloseTabRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewRestoreTabs]: {
    request: BrowserViewRestoreTabsRequest;
    response: BrowserViewRestoredTabShell[];
  };
  [PlatformChannels.BrowserViewUpdateViewport]: {
    request: { tabId: string; viewport: BrowserViewportSize | null };
    response: void;
  };
  [PlatformChannels.EmbeddedBrowserJavaScriptDialog]: {
    request: {
      type: "alert" | "confirm";
      message: string;
    };
    response: {
      handled: boolean;
      value?: boolean;
    };
  };
  [PlatformChannels.UpdateReady]: {
    request: string;
    response: void;
  };
  [PlatformChannels.UpdateCheckResult]: {
    request: UpdateCheckResultPayload;
    response: void;
  };
  [PlatformChannels.UpdateStateChanged]: {
    request: UpdateStatePayload;
    response: void;
  };
  [PlatformChannels.GetUpdateState]: {
    request: void;
    response: UpdateStatePayload;
  };
  [PlatformChannels.DownloadUpdate]: {
    request: void;
    response: void;
  };
  [PlatformChannels.CancelUpdateDownload]: {
    request: void;
    response: void;
  };
  [PlatformChannels.OpenUpdateStatusWindow]: {
    request: void;
    response: void;
  };
  [PlatformChannels.GetAutoUpdatePreferences]: {
    request: void;
    response: {
      autoDownloadAndInstallUpdates: boolean;
    };
  };
  [PlatformChannels.SetAutoDownloadAndInstallUpdates]: {
    request: boolean;
    response: void;
  };
  [PlatformChannels.GetZaicodeLauncherPreferences]: {
    request: void;
    response: { autoRestartOnCrash: boolean; saimailWorkspace: string | null };
  };
  [PlatformChannels.SetZaicodeAutoRestartOnCrash]: {
    request: boolean;
    response: { autoRestartOnCrash: boolean; saimailWorkspace: string | null };
  };
  [PlatformChannels.SetZaicodeSaimailWorkspace]: {
    request: string | null;
    response: { autoRestartOnCrash: boolean; saimailWorkspace: string | null };
  };
  [PlatformChannels.InitZaicodeSaimailWorkspace]: {
    request: string;
    response: { ok: boolean; message: string };
  };
  [PlatformChannels.GetZaicodeSaimailPost]: {
    request: void;
    response: ZaicodeSaimailPostStatus;
  };
  [PlatformChannels.RunZaicodeSaimailPost]: {
    request: ZaicodeSaimailPostAction;
    response: ZaicodeSaimailPostResult;
  };
  [PlatformChannels.ListZaicodeSaimailReadLetters]: {
    request: void;
    response: ZaicodeSaimailReadLetterList;
  };
  [PlatformChannels.OpenZaicodeSaimailLetter]: {
    /** The envelope to decrypt and the durable state the widget last saw. */
    request: { envelopeId: string; state: "UNREAD" | "READ" };
    response: ZaicodeSaimailOpenedLetter;
  };
  [PlatformChannels.GetZaicodePixelExact]: {
    request: void;
    /** `screen` (SRC-062): auto / pixel / smooth; `pixelExact` = what this start applied. */
    response: { pixelExact: boolean; screen: ZaicodeScreenMode };
  };
  [PlatformChannels.SetZaicodePixelExact]: {
    /** A screen mode, or the older on/off (true = pixel, false = smooth). Applies on the next start. */
    request: boolean | ZaicodeScreenMode;
    response: { pixelExact: boolean; screen: ZaicodeScreenMode };
  };
  [PlatformChannels.GetZaicodeSplashPrefs]: {
    request: void;
    response: ZaicodeSplashPrefsState;
  };
  [PlatformChannels.SetZaicodeSplashPrefs]: {
    /** `imagePath` = a picked picture file copied into ZAICODE's data; null clears the custom picture. */
    request: ZaicodeSplashPrefsInput;
    response: ZaicodeSplashPrefsState;
  };
  [PlatformChannels.ZaicodeQuitApp]: {
    request: void;
    response: { ok: boolean };
  };
  [PlatformChannels.SetZaicodeProtrailGlobal]: {
    /** A ProTrail config (normalized again in main), or null = no desktop-wide overlays. */
    request: unknown;
    response: ZaicodeProtrailGlobalStatus;
  };
  [PlatformChannels.GetZaicodeProtrailGlobalStatus]: {
    request: void;
    response: ZaicodeProtrailGlobalStatus;
  };
  [PlatformChannels.GetZaicodeCustomizationInfo]: {
    request: void;
    response: ZaicodeCustomizationInfo;
  };
  [PlatformChannels.ListZaicodeCustomSounds]: {
    request: void;
    response: ZaicodeCustomSoundList;
  };
  [PlatformChannels.ReadZaicodeCustomSound]: {
    /** Path inside customization\sounds. */
    request: string;
    response: ZaicodeCustomSoundReadResult;
  };
  [PlatformChannels.WriteZaicodeCustomSound]: {
    request: ZaicodeCustomSoundWriteRequest;
    response: ZaicodeCustomWriteResult;
  };
  [PlatformChannels.ListZaicodeCustomPresets]: {
    request: void;
    response: ZaicodeCustomPresetEntry[];
  };
  [PlatformChannels.ReadZaicodeCustomPreset]: {
    request: string;
    response: ZaicodeCustomPresetReadResult;
  };
  [PlatformChannels.WriteZaicodeCustomPreset]: {
    request: ZaicodeCustomPresetWriteRequest;
    response: ZaicodeCustomWriteResult;
  };
  [PlatformChannels.OpenZaicodeCustomization]: {
    /** What to open; `file` (a path inside that folder) shows the file selected instead. */
    request: { kind: ZaicodeCustomizationKind; file?: string };
    response: { ok: boolean; message: string };
  };
  [PlatformChannels.ZaicodeCustomizationChanged]: {
    request: ZaicodeCustomizationChange;
    response: void;
  };
  [PlatformChannels.GetZaicodeUpdates]: {
    request: void;
    response: import("./zaicode-updates.js").ZaicodeUpdatesState;
  };
  [PlatformChannels.CheckZaicodeUpdates]: {
    request: void;
    response: import("./zaicode-updates.js").ZaicodeUpdatesState;
  };
  [PlatformChannels.ApplyZaicodeUpdates]: {
    /** Empty = every part with something new. */
    request: import("./zaicode-updates.js").ZaicodeUpdateComponentId[];
    response: import("./zaicode-updates.js").ZaicodeUpdatesState;
  };
  [PlatformChannels.SetZaicodeUpdateAuto]: {
    request: {
      component: import("./zaicode-updates.js").ZaicodeUpdateComponentId;
      enabled: boolean;
    };
    response: import("./zaicode-updates.js").ZaicodeUpdatesState;
  };
  [PlatformChannels.RollbackZaicodeUpdate]: {
    request: void;
    response: import("./zaicode-updates.js").ZaicodeUpdatesState;
  };
  [PlatformChannels.RunZaicodeDoctor]: {
    request: { repair: boolean };
    response: import("./zaicode-updates.js").ZaicodeDoctorReport;
  };
  [PlatformChannels.ExportZaicodeDiagnostics]: {
    request: void;
    response: import("./zaicode-updates.js").ZaicodeDiagnosticsExportResult;
  };
  [PlatformChannels.GetZaicodePersona]: {
    request: void;
    response: import("./zaicode-persona.js").ZaicodePersonaSettings;
  };
  [PlatformChannels.SetZaicodePersona]: {
    request: import("./zaicode-persona.js").ZaicodePersonaSettings;
    response: import("./zaicode-persona.js").ZaicodePersonaSettings;
  };
  [PlatformChannels.ZaicodePersonaChanged]: {
    request: import("./zaicode-persona.js").ZaicodePersonaSettings;
    response: void;
  };
  [PlatformChannels.ZaicodeUpdatesChanged]: {
    request: import("./zaicode-updates.js").ZaicodeUpdatesState;
    response: void;
  };
  [PlatformChannels.GetZaicodeSharedLimits]: {
    request: void;
    response: import("./zaicode-shared-limits.js").ZaicodeSharedLimitsRead;
  };
  [PlatformChannels.ConsumeZaicodeResetCredit]: {
    /** `creditId` null lets the backend pick the next credit. */
    request: { accountId: string; creditId: string | null };
    response: ZaicodeResetConsumeResult;
  };
  [PlatformChannels.SaveZaicodeSettingsSnapshot]: {
    request: string;
    response: {
      ok: boolean;
      message: string;
      sourcePath: string | null;
      backupPath: string | null;
    };
  };
  [PlatformChannels.MoveWindowBy]: {
    request: { dx: number; dy: number };
    response: { success: boolean };
  };
  [PlatformChannels.SnapWindowZone]: {
    request: { fx: number; fy: number; fw: number; fh: number; state?: "normal" | "maximized" };
    response: { success: boolean };
  };
  [PlatformChannels.SettingsChanged]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ApplicationLocaleChanged]: {
    request: Locale;
    response: void;
  };
  [PlatformChannels.GetSystemLocale]: {
    request: void;
    response: Locale;
  };
  [PlatformChannels.GetDesktopSessionActivity]: {
    request: void;
    response: {
      runningAgentSessionCount: number;
    };
  };
  [PlatformChannels.GetDesktopZoomLevel]: {
    request: void;
    response: DesktopZoomState;
  };
  [PlatformChannels.DesktopZoomLevelChanged]: {
    request: DesktopZoomState;
    response: void;
  };
  [PlatformChannels.PostUpdateReleaseNotes]: {
    request: PostUpdateReleaseNotesPayload;
    response: void;
  };
  [PlatformChannels.AcknowledgePostUpdateReleaseNotes]: {
    request: string;
    response: void;
  };
  [PlatformChannels.SkipUpdateVersion]: {
    request: string;
    response: void;
  };
  [PlatformChannels.QuitAndInstallUpdate]: {
    request: void;
    response: void;
  };
  [PlatformChannels.GetInstalledEditors]: {
    request: void;
    response: EditorInfo[];
  };
  [PlatformChannels.GetApplicationIcon]: {
    request: string | import("./platform.js").ApplicationIconRequest;
    response: import("./platform.js").ApplicationIconInfo | null;
  };
  [PlatformChannels.OpenInEditor]: {
    request: { editorId: string; path: string; options?: OpenInEditorOptions };
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.CloseActiveContextRequest]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ExecuteDesktopCommand]: {
    request: DesktopCommandId | DesktopCommandRequest;
    // 返回值直通 main 进程 handler 的 return（GetCuaOsSupport 返回 CuaOsSupport），
    // 与 renderer 侧 IPlatformService.executeDesktopCommand 的 Promise<unknown> 对齐。
    response: unknown;
  };
  [PlatformChannels.SetApplicationLocale]: {
    request: Locale;
    response: void;
  };
  [PlatformChannels.SetTitleBarTheme]: {
    request: DesktopTitleBarTheme;
    response: void;
  };
}
