/**
 * T44: the SessionStart hook context (the SAIPEN brief, or any project's own
 * SessionStart hooks) lives only in the runtime's message history; it is never
 * persisted. A CLEAR, a conversation rewind and a compaction rebuild that
 * history without it, while the session id and the runtime stay the same. The
 * brief was gone until an app restart started a new runtime.
 *
 * Each rebuild begins a new context generation, and its one SessionStart run
 * says why ("clear", "resume", "compact"):
 * - CLEAR and rewind: at the next turn's start (turn.ts), so the brief shows
 *   the goal and memory as they are when work resumes;
 * - compaction: right after it, because a compaction inside a running turn is
 *   followed by more model steps of that same turn.
 * `runSessionStartHooks` stays the only path that runs SessionStart hooks; the
 * surviving session id is never taken as proof that the brief is still there.
 */
import { HookEventName, traceContextToLogContext } from "../deps.js";
import type { Model, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import { isTurnCancellationError } from "../helpers/index.js";
import type { compactActiveConversation } from "./compact-active.js";
import { lifecycleHookContextHeader } from "./hooks.js";

export type SessionContextGenerationSource = "clear" | "compact" | "resume";

/** The conversation was rebuilt without its SessionStart context: the next run delivers it again. */
export function beginSessionContextGeneration(
  runtime: Pick<AgentRuntimeInternal, "sessionStartHookRan" | "pendingSessionStartSource" | "pendingSessionStartHooks">,
  source: SessionContextGenerationSource,
): void {
  runtime.sessionStartHookRan = false;
  runtime.pendingSessionStartSource = source;
  runtime.pendingSessionStartHooks = undefined;
}

const SESSION_START_CONTEXT_HEADER = lifecycleHookContextHeader(HookEventName.SessionStart);

/** The runtime-only entry a SessionStart run put into the history. */
export function isSessionStartHookContextEntry(entry: RuntimeMessageEntry): boolean {
  return (
    isRuntimeAttachmentEntry(entry) &&
    entry.metadata.source === "hook_context" &&
    entry.content.startsWith(SESSION_START_CONTEXT_HEADER)
  );
}

/** A compaction may keep the old brief among its recent entries; the new generation brings the current one. */
export function withoutSessionStartHookContext(
  entries: readonly RuntimeMessageEntry[],
): RuntimeMessageEntry[] {
  return entries.filter((entry) => !isSessionStartHookContextEntry(entry));
}

/**
 * Runs the generation's SessionStart now and puts its context into the
 * history. A hook that fails is logged, never turned into a failed
 * compaction; a cancelled turn stays cancelled.
 */
async function deliverSessionStartContext(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  signal?: AbortSignal,
  model?: Pick<Model, "providerId" | "modelId">,
): Promise<RuntimeMessageEntry | undefined> {
  try {
    const result = await runtime.runSessionStartHooks("compact", traceContext, signal, model);
    return runtime.injectHookAdditionalContextIntoMessageHistory(
      HookEventName.SessionStart,
      result.additionalContexts,
    );
  } catch (error) {
    if (isTurnCancellationError(error, signal)) throw error;
    runtime.logger?.warn("SessionStart context after compaction failed", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session_start.compact_restore_failed",
      module: "core.runtime",
    });
    return undefined;
  }
}

type CompactActiveConversation = typeof compactActiveConversation;

/**
 * Every compaction (manual, auto, reactive) goes through this: a compacted
 * history is a new context generation. The returned entries are what an
 * auto or reactive compaction hands to the running turn's next request, so
 * the brief is there too, once.
 */
export function withSessionStartAfterCompaction(
  compact: CompactActiveConversation,
): CompactActiveConversation {
  return async function compactWithSessionStart(
    this: AgentRuntimeInternal,
    customInstructions,
    turnTraceContext,
    events,
    options = {},
  ) {
    const result = await compact.call(this, customInstructions, turnTraceContext, events, options);
    if (result.outcome !== "compacted") return result;
    const history = this.messageHistory.borrowReadOnlyRuntimeEntries();
    if (history.some(isSessionStartHookContextEntry)) {
      this.messageHistory.replaceMessages(withoutSessionStartHookContext(history));
    }
    beginSessionContextGeneration(this, "compact");
    const entry = await deliverSessionStartContext(
      this,
      turnTraceContext,
      options.abortSignal,
      options.model,
    );
    return {
      ...result,
      entries: [...withoutSessionStartHookContext(result.entries), ...(entry ? [entry] : [])],
    };
  };
}
