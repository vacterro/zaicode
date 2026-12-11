import { DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS } from "@zcode/contracts";
import { CoreErrorType, createCoreError } from "../deps.js";

/**
 * The whole-operation wall clock for one compact summary, as an object the two
 * attempt paths share: the stream, and the one non-streaming fallback.
 *
 * `race` is what makes the bound hold against a transport that ignores the abort
 * signal: the operation fails at the deadline and reports the truth, instead of
 * waiting for a cooperating adapter. A streaming attempt also has the adapters'
 * per-read idle timeout, but `generateText` has none at all, and the outer auto
 * compact retries the whole thing three times -- each able to wait another idle
 * window. Without this, one compact operation can hang for ever.
 */
export interface CompactSummaryDeadline {
  readonly signal: AbortSignal;
  fired(): boolean;
  error(): CompactSummaryDeadlineError | undefined;
  race<T>(promise: Promise<T>): Promise<T>;
  dispose(): void;
}

export function createCompactSummaryDeadline(
  parentSignal: AbortSignal | undefined,
  overallDeadlineMs: number,
): CompactSummaryDeadline {
  const controller = new AbortController();
  const detachParent = (): void => {
    if (parentSignal) parentSignal.removeEventListener("abort", abortFromParent);
  };
  const abortFromParent = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason);
    }
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      abortFromParent();
    } else {
      parentSignal.addEventListener("abort", abortFromParent, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadlineError: CompactSummaryDeadlineError | undefined;
  let rejectOnDeadline: ((error: unknown) => void) | undefined;
  if (overallDeadlineMs > 0) {
    const race = new Promise<never>((_, reject) => {
      rejectOnDeadline = reject;
    });
    // The race may already be settled by a fast success; mark it handled so a
    // late deadline cannot surface as an unhandled rejection.
    void race.catch(() => {});
    timer = setTimeout(() => {
      deadlineError = new CompactSummaryDeadlineError(overallDeadlineMs);
      controller.abort(deadlineError);
      rejectOnDeadline?.(deadlineError);
    }, overallDeadlineMs);

    return {
      signal: controller.signal,
      fired: () => controller.signal.aborted,
      error: () => deadlineError,
      race: <T>(promise: Promise<T>): Promise<T> =>
        Promise.race([promise, race]) as Promise<T>,
      dispose: () => {
        if (timer !== undefined) clearTimeout(timer);
        detachParent();
      },
    };
  }

  return {
    signal: controller.signal,
    fired: () => controller.signal.aborted,
    error: () => deadlineError,
    race: <T>(promise: Promise<T>): Promise<T> => promise,
    dispose: detachParent,
  };
}

const COMPACT_SUMMARY_DEADLINE_ERROR_CODE = "COMPACT_SUMMARY_DEADLINE_EXCEEDED";

/**
 * Runs one attempt under the deadline. A rejection the deadline itself caused is
 * always surfaced as the same non-retryable core error, whether it arrived from the
 * aborted attempt or from the race that stopped waiting for it.
 *
 * The `fired` pre-check is the whole reason this is a function: once the budget is
 * spent, an attempt must not even start, so a spent stream cannot hand its
 * replacement attempt a fresh one.
 */
export async function runCompactSummaryAttempt<T>(
  deadline: CompactSummaryDeadline,
  attempt: () => Promise<T>,
): Promise<T> {
  if (deadline.fired()) {
    throw compactSummaryDeadlineCoreError(deadline.error());
  }
  try {
    return await deadline.race(attempt());
  } catch (error) {
    if (deadline.fired() || isCompactSummaryDeadlineError(error)) {
      throw compactSummaryDeadlineCoreError(deadline.error() ?? error);
    }
    throw error;
  }
}

/** 2 × 默认 stream idle 上限：一次健康的流式 summary 加一次非流式 fallback 都装得下，整体仍有界。 */
const DEFAULT_COMPACT_SUMMARY_OVERALL_DEADLINE_MS = DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS * 2;

export function resolveCompactSummaryOverallDeadlineMs(override: number | undefined): number {
  // ponytail: 上限暂取 contracts 默认 idle timeout 的 2 倍；接入设置面板时改为读
  // adapters config 的 modelStream.idleTimeoutMs 派生并允许操作员显式覆盖。
  if (override === undefined) return DEFAULT_COMPACT_SUMMARY_OVERALL_DEADLINE_MS;
  if (typeof override !== "number" || !Number.isFinite(override)) return 0;
  return override;
}

export class CompactSummaryDeadlineError extends Error {
  readonly code = COMPACT_SUMMARY_DEADLINE_ERROR_CODE;
  readonly deadlineMs: number;

  constructor(deadlineMs: number) {
    super(`Compact summary exceeded its ${deadlineMs}ms overall deadline.`);
    this.name = "CompactSummaryDeadlineError";
    this.deadlineMs = deadlineMs;
  }
}

export function isCompactSummaryDeadlineError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new WeakSet<object>();
  for (let depth = 0; depth <= 6; depth += 1) {
    if (current === null || typeof current !== "object" || seen.has(current)) return false;
    seen.add(current);
    const record = current as { code?: unknown; cause?: unknown };
    if (record.code === COMPACT_SUMMARY_DEADLINE_ERROR_CODE) return true;
    current = record.cause;
  }
  return false;
}

export function compactSummaryDeadlineCoreError(error: unknown): Error {
  const deadlineError =
    error instanceof CompactSummaryDeadlineError
      ? error
      : new CompactSummaryDeadlineError(Number.NaN);
  // retryable:false 让外层 auto compact 的 3 次预算在这里停住：整体墙钟已用尽，
  // 再排一次新的 compact 请求只会重复同一个无限等待。
  return createCoreError(CoreErrorType.ModelError, deadlineError.message, {
    cause: error instanceof Error ? error : undefined,
    context: {
      compactSummaryDeadlineExceeded: true,
      ...(Number.isFinite(deadlineError.deadlineMs)
        ? { compactSummaryDeadlineMs: deadlineError.deadlineMs }
        : {}),
    },
    recoverable: true,
    retryable: false,
  });
}
