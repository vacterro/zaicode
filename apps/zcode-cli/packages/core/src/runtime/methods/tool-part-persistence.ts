import type {
  CompletedToolPartMetadata,
  MessageId,
  Model,
  PartId,
  ToolCall,
  ToolExecutionResult,
  TraceContext,
  TurnId,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ToolAdmissionClock } from "./tool-admission-clock.js";
import { modelContentForToolResult, requireRuntimeToolCallName } from "../helpers/index.js";
import { persistToolResultMediaAttachments } from "../helpers/tool-result-media-persistence.js";
import { completedToolPartMetadata, mcpToolPartMetadata } from "./tool-part-metadata.js";

const EMPTY_TOOL_NAME_PLACEHOLDER = "empty_tool_name";
const PROVIDER_TOOL_NAME_METADATA_KEY = "providerToolName";

interface NonEmptyToolNameProjection {
  metadata?: Record<string, unknown>;
  toolName: string;
}

export function projectToolNameForNonEmptyBoundary(toolName: string): NonEmptyToolNameProjection {
  if (toolName.trim().length > 0) {
    return { toolName };
  }
  return {
    metadata: { [PROVIDER_TOOL_NAME_METADATA_KEY]: toolName },
    toolName: EMPTY_TOOL_NAME_PLACEHOLDER,
  };
}

export async function persistPendingToolPart(
  runtime: AgentRuntimeInternal,
  options: {
    assistantMessageId: MessageId;
    declarationIndex: number;
    input: Record<string, unknown>;
    initializedAt: number | undefined;
    partID: PartId;
    toolCall: ToolCall;
    traceContext: TraceContext;
    metadata?: CompletedToolPartMetadata;
    model: Model;
    /** Why the call has not started yet, for the timing panel. */
    waitingFor?: "source_check";
  },
): Promise<void> {
  const projected =
    typeof options.toolCall.name === "string" && options.toolCall.name.trim().length === 0
      ? projectToolNameForNonEmptyBoundary(options.toolCall.name)
      : {
          toolName: requireRuntimeToolCallName(options.toolCall, {
            logger: runtime.logger,
            model: options.model,
            source: "persistPendingToolPart",
            traceContext: options.traceContext,
          }),
        };
  await runtime.persistPart(
    {
      id: options.partID,
      sessionID: runtime.sessionId,
      messageID: options.assistantMessageId,
      type: "tool",
      callID: options.toolCall.id,
      declarationIndex: options.declarationIndex,
      tool: projected.toolName,
      metadata: {
        ...projected.metadata,
        ...options.metadata,
        ...(options.initializedAt !== undefined ? { toolInitializedAt: options.initializedAt } : {}),
        ...(options.waitingFor ? { toolWait: options.waitingFor } : {}),
      },
      state: {
        status: "pending",
        input: options.input,
        raw: JSON.stringify({
          tool: projected.toolName,
          input: options.toolCall.input,
        }),
      },
    },
    options.traceContext,
  );
}

export async function persistTerminalToolPart(
  runtime: AgentRuntimeInternal,
  options: {
    admissionClock?: ToolAdmissionClock;
    assistantMessageId: MessageId;
    content: string;
    declarationIndex: number;
    input: Record<string, unknown>;
    partID: PartId;
    result: ToolExecutionResult;
    signal?: AbortSignal;
    traceContext: TraceContext;
    turnId: TurnId;
  },
): Promise<number | undefined> {
  const { result, assistantMessageId, content, declarationIndex, input, partID, traceContext, turnId } = options;
  const { toolName, metadata } = projectToolNameForNonEmptyBoundary(result.toolName);
  const media = result.success
    ? await persistToolResultMediaAttachments({
        artifactStore: runtime.artifactStore,
        assistantMessageId,
        content: modelContentForToolResult(result),
        sessionId: runtime.sessionId,
        sessionStore: runtime.sessionStore,
        signal: options.signal,
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        traceContext,
        turnId,
      })
    : undefined;
  const time = { start: result.startedAt.getTime(), end: result.completedAt.getTime() };
  await runtime.persistPart({
    id: partID,
    sessionID: runtime.sessionId,
    messageID: assistantMessageId,
    type: "tool",
    callID: result.toolCallId,
    declarationIndex,
    tool: toolName,
    metadata: options.admissionClock
      ? { ...metadata, toolTiming: options.admissionClock.snapshot(result.performance?.permissionWaitMs) }
      : metadata,
    state: result.success
      ? {
          status: "completed",
          input,
          output: content,
          title: toolName,
          metadata: {
            ...completedToolPartMetadata(result),
            ...(media ? { modelContentLayout: media.modelContentLayout } : {}),
          },
          time,
          ...(media ? { attachments: media.attachments } : {}),
        }
      : {
          status: "error",
          input,
          error: result.error?.message ?? content,
          // 冷恢复使用原始模型文本，UI 错误保留概括内容。
          metadata: {
            ...mcpToolPartMetadata(runtime.registry.getMetadata(result.toolName)?.mcpPresentation),
            ...(typeof result.modelContent === "string" ? { modelContent: result.modelContent } : {}),
          },
          time,
        },
  }, traceContext);
  return runtime.sessionStore ? Date.now() : undefined;
}
