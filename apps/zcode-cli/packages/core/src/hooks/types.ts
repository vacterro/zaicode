import type {
  ExecutionPort,
  HookEventName,
  HookExecutionDescriptor,
  HookInput,
  HookJSONOutput,
  HookPermissionDecision,
  HookSourceKind,
  HookStopAwait,
  HooksRuntimeConfig,
  WorkspaceHookBundleSnapshot,
  Logger,
  PermissionRequestHookDecision,
  SessionEvent,
} from "@zcode/contracts";

import type { WorkspaceHookRuntimeAdmissionPort } from "./workspace-hook-runtime-admission.js";

export interface HookCallbackContext {
  hookIndex: number;
  signal?: AbortSignal;
}

/**
 * 配置 Hook 的执行器可以附带 stderr 等诊断；这些信息只进入生命周期事件，
 * 不参与 Hook 决策，也不会作为 Hook JSON 输出暴露给模型。
 */
export interface HookCallbackDiagnostics {
  errorMessage?: string;
  stderrPreview?: string;
  stdoutPreview?: string;
}

export interface HookCallbackResult {
  kind: "hookCallbackResult";
  diagnostics?: HookCallbackDiagnostics;
  output?: HookJSONOutput;
}

export type HookCallback = (
  input: HookInput,
  context: HookCallbackContext,
) =>
  | HookJSONOutput
  | HookCallbackResult
  | void
  | Promise<HookJSONOutput | HookCallbackResult | void>;

export interface HookRunAdmissionDecision {
  allowed: boolean;
  reasonCode?: string;
  skipLifecycle?: boolean;
}

export interface HookRegistration {
  admission?: (input: HookInput) => HookRunAdmissionDecision;
  async?: boolean;
  callback: HookCallback;
  descriptor?: HookExecutionDescriptor | ((input: HookInput) => HookExecutionDescriptor);
  event: HookEventName;
  matcher?: string;
  /** T-815: this hook runs SAIPEN and stays silent while SAIPEN is switched off. */
  saipen?: boolean;
  /** The managed SAIPEN brief can be retried after a callback failure. */
  retrySessionStartOnFailure?: boolean;
  source?: string;
  sourceKind?: HookSourceKind;
  timeoutMs?: number;
}

export interface HookRunOptions {
  matchValue?: string;
  matchValues?: readonly string[];
  signal?: AbortSignal;
  sessionStartRetry?: readonly HookRegistration[];
}

export interface HookRunResult {
  additionalContexts: string[];
  failedSessionStartHooks?: HookRegistration[];
  blockRequested?: boolean;
  hookPermissionDecisionReason?: string;
  permissionBehavior?: HookPermissionDecision;
  permissionRequestResult?: PermissionRequestHookDecision;
  preventContinuation?: boolean;
  stopShouldContinue?: boolean;
  stopReason?: string;
  /** SAIHANDOFF XXVII: a gated continuation that must wait on one background job. */
  saipenAwait?: HookStopAwait;
  /** SAIHANDOFF XXVIII add-2: a SAIPEN hook answered the Stop with continue(block); SAIPEN bounds it itself. */
  saipenStopContinue?: boolean;
  updatedInput?: unknown;
}

export interface HookRunner {
  run(input: HookInput, options?: HookRunOptions): Promise<HookRunResult>;
}

export interface HookRunnerOptions {
  defaultTimeoutMs?: number;
  /** T-815: read before every run; true skips the hooks that belong to SAIPEN. */
  isSaipenOff?: () => boolean;
  emitEvent?: (event: SessionEvent) => Promise<void>;
  hooks?: HookRegistration[];
  logger?: Logger;
}

export interface ConfiguredHookRunnerOptions {
  config: HooksRuntimeConfig;
  emitEvent?: (event: SessionEvent) => Promise<void>;
  executionPort: ExecutionPort;
  getWorkingDirectory: () => string;
  isSaipenOff?: () => boolean;
  logger?: Logger;
  workspaceHookAdmission?: WorkspaceHookRuntimeAdmissionPort;
  workspaceHookSnapshot?: WorkspaceHookBundleSnapshot;
}
