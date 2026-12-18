import { HookEventName } from "../deps.js";
import type { HookRunResult, Model, TraceContext, TurnState } from "../deps.js";
import type { HookEventName as HookEventNameType } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";

const MAX_STOP_HOOK_CONTINUATIONS = 3;

const EMPTY_HOOK_RESULT: HookRunResult = {
  additionalContexts: [],
};
const HOOK_CONTEXT_MAX_CHARS = 24_000;
const HOOK_PREVIEW_MAX_CHARS = 4_000;

type SessionStartSource = "startup" | "resume" | "clear" | "compact";

export async function runSessionStartHooks(
  this: AgentRuntimeInternal,
  source: SessionStartSource,
  traceContext: TraceContext,
  signal?: AbortSignal,
  model?: Pick<Model, "providerId" | "modelId">,
): Promise<HookRunResult> {
  if (this.sessionStartHookRan) return EMPTY_HOOK_RESULT;
  // T44: a CLEAR, a rewind or a compaction began a new context generation
  // (session-start-generation.ts); its one SessionStart names why, whichever
  // boundary reaches it first.
  const effectiveSource = this.pendingSessionStartSource ?? source;
  await this.workspaceHookAdmission?.activate(effectiveSource, signal);
  this.sessionStartHookRan = true;
  this.pendingSessionStartSource = undefined;
  if (!this.hookRunner) return EMPTY_HOOK_RESULT;

  const selectedModel = model ?? this.getSessionModelSelection();
  try {
    const result = await this.hookRunner.run(
      {
        agentName: this.config.agentName,
        cwd: this.workingDirectory,
        hookEventName: HookEventName.SessionStart,
        mode: this.getMode(),
        model: selectedModel ? `${selectedModel.providerId}/${selectedModel.modelId}` : undefined,
        sessionId: this.sessionId,
        source: effectiveSource,
        timestamp: new Date().toISOString(),
        traceId: traceContext.traceId,
        turnId: traceContext.turnId,
      },
      { matchValue: effectiveSource, signal, sessionStartRetry: this.pendingSessionStartHooks },
    );
    this.pendingSessionStartHooks = result.failedSessionStartHooks;
    if (this.pendingSessionStartHooks?.length) {
      this.sessionStartHookRan = false;
      this.pendingSessionStartSource = effectiveSource;
    }
    return result;
  } catch (error) {
    // A run cut off (a cancelled turn) delivered nothing: the next boundary owes it.
    this.sessionStartHookRan = false;
    this.pendingSessionStartSource = effectiveSource;
    throw error;
  }
}

export async function runUserPromptSubmitHooks(
  this: AgentRuntimeInternal,
  prompt: string,
  attachments: TurnState["attachments"] | undefined,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<HookRunResult> {
  if (!this.hookRunner) return EMPTY_HOOK_RESULT;

  return this.hookRunner.run(
    {
      agentName: this.config.agentName,
      attachmentsSummary: summarizeTurnAttachments(attachments),
      cwd: this.workingDirectory,
      hookEventName: HookEventName.UserPromptSubmit,
      mode: this.getMode(),
      prompt,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      traceId: traceContext.traceId,
      turnId: traceContext.turnId,
    },
    { signal },
  );
}

export async function runStopHooks(
  this: AgentRuntimeInternal,
  response: string,
  toolCallCount: number,
  traceContext: TraceContext,
  signal?: AbortSignal,
  stopHookActive = false,
): Promise<HookRunResult> {
  if (!this.hookRunner) return EMPTY_HOOK_RESULT;
  const responsePreview = truncateForHook(response, HOOK_PREVIEW_MAX_CHARS);

  return this.hookRunner.run(
    {
      agentName: this.config.agentName,
      cwd: this.workingDirectory,
      hookEventName: HookEventName.Stop,
      mode: this.getMode(),
      responsePreview,
      responseText: response,
      sessionId: this.sessionId,
      stopHookActive,
      timestamp: new Date().toISOString(),
      toolCallCount,
      traceId: traceContext.traceId,
      turnId: traceContext.turnId,
    },
    { signal },
  );
}

export function injectHookAdditionalContextIntoMessageHistory(
  this: AgentRuntimeInternal,
  eventName: HookEventNameType,
  additionalContexts: readonly string[],
): RuntimeMessageEntry | undefined {
  if (additionalContexts.length === 0) return undefined;
  const entry = systemReminderAttachmentEntry(
    "hook_context",
    formatLifecycleHookAdditionalContextBody(eventName, additionalContexts),
  );
  this.messageHistory.addEntries([entry]);
  return entry;
}

export function shouldContinueAfterStopHooks(
  result: HookRunResult,
  continuationCount: number,
): boolean {
  if (result.stopShouldContinue !== true) return false;
  // SAIHANDOFF XXVII: a gated continuation is not runnable work. The host
  // yields and resumes on the background job's own completion event; it must
  // not spend a model request re-reading the same refusal.
  if (result.saipenAwait !== undefined) return false;
  if (result.additionalContexts.length === 0) return false;
  // SAIHANDOFF XXVIII addendum-2: SAIPEN 0.x bounds its own Stop continuation
  // (progress guard, `goal pause`, nothing actionable left). A fixed cap would
  // cut a bare `cc` run short; the cap stays for every other hook.
  if (result.saipenStopContinue === true) return true;
  return continuationCount < MAX_STOP_HOOK_CONTINUATIONS;
}

/** The first line of every lifecycle hook context entry; it names the event. */
export function lifecycleHookContextHeader(eventName: HookEventNameType): string {
  return `${eventName} hook additional context: `;
}

function formatLifecycleHookAdditionalContextBody(
  eventName: HookEventNameType,
  additionalContexts: readonly string[],
): string {
  const body = additionalContexts.map((context, index) => `#${index + 1}\n${context}`).join("\n\n");
  return truncateForHook(
    [lifecycleHookContextHeader(eventName), body].join("\n"),
    HOOK_CONTEXT_MAX_CHARS,
  );
}

function summarizeTurnAttachments(
  attachments: TurnState["attachments"] | undefined,
): string | undefined {
  if (!attachments || attachments.length === 0) return undefined;

  return attachments
    .map((attachment, index) => {
      if (attachment.path) return `${index + 1}:${attachment.type}:${attachment.path}`;
      if (attachment.content)
        return `${index + 1}:${attachment.type}:inline:${attachment.content.length} chars`;
      return `${index + 1}:${attachment.type}`;
    })
    .join("\n");
}

function truncateForHook(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}...`;
}
