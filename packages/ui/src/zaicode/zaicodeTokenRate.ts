import { useSyncExternalStore } from "react";
import type { ConversationTelemetryFact } from "@zcode/shared/zcode-protocol-v4";

/**
 * Tokens-per-second meter: how fast the model of a session writes its answer.
 *
 * Fed by the conversation telemetry supervisor from three runtime facts:
 * `model.request.status` (a request starts), `stream.chunk` (text or thought
 * arrives, with its length) and `usage.delta` (the provider's own output-token
 * count for a request).
 *
 * - While a request streams, the rate is an ESTIMATE: streamed characters over
 *   the time since the first chunk, converted with this session's measured
 *   characters-per-token (4 until a request has been measured). It is marked
 *   `estimated` and the meter shows it with "~".
 * - When the provider reports the request's output tokens, the rate is EXACT:
 *   those tokens over the time from the first streamed chunk to the report.
 *   Hidden reasoning (reasoning tokens but no thought text streamed) is taken
 *   out of the count, since it was generated before the first visible chunk.
 *
 * The window starts at the first chunk, not at the request: prompt processing
 * (time to first token) is not generation speed.
 */

export const ZAICODE_TOKEN_RATE_DEFAULT_CHARS_PER_TOKEN = 4;
/** Shortest window a rate is computed over; shorter ones are noise. */
export const ZAICODE_TOKEN_RATE_MIN_WINDOW_MS = 250;
/** Shortest window a live estimate is shown for. */
export const ZAICODE_TOKEN_RATE_MIN_LIVE_MS = 1_000;
const MIN_CHARS_PER_TOKEN = 1.5;
const MAX_CHARS_PER_TOKEN = 8;
/** At most one listener notification per this many ms while streaming. */
const NOTIFY_INTERVAL_MS = 400;

export interface ZaicodeTokenRateReading {
  tokensPerSecond: number;
  /** true while streaming (estimate from text), false once the provider counted. */
  estimated: boolean;
  /** Output tokens behind the reading (estimated or counted). */
  tokens: number;
  /** Window the rate is measured over. */
  durationMs: number;
}

interface RequestSegment {
  requestId: string | null;
  /** null until the request streams its first chunk. */
  firstChunkAt: number | null;
  lastChunkAt: number;
  textChars: number;
  thoughtChars: number;
  outputTokens: number;
  reasoningTokens: number;
  /** null until the provider reports the request. */
  reportedAt: number | null;
}

interface SessionRate {
  segment: RequestSegment | null;
  /** Last exact reading (kept after the turn ends). */
  last: ZaicodeTokenRateReading | null;
  charsPerToken: number;
}

export interface ZaicodeTokenUsageFact {
  requestId?: string;
  outputTokens: number;
  reasoningTokens?: number;
}

function emptySegment(requestId: string | null): RequestSegment {
  return {
    requestId,
    firstChunkAt: null,
    lastChunkAt: 0,
    textChars: 0,
    thoughtChars: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    reportedAt: null,
  };
}

export class ZaicodeTokenRateTracker {
  private readonly sessions = new Map<string, SessionRate>();

  private session(sessionId: string): SessionRate {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = { segment: null, last: null, charsPerToken: ZAICODE_TOKEN_RATE_DEFAULT_CHARS_PER_TOKEN };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  /** A model request starts: a new measuring window (the previous reading stays shown). */
  requestStarted(sessionId: string, requestId: string): void {
    const entry = this.session(sessionId);
    if (entry.segment?.requestId === requestId) return; // a repeated start of the same request
    entry.segment = emptySegment(requestId);
  }

  /** Streamed model output. Tool/subagent output (parentToolCallId) is not the model's. */
  chunk(sessionId: string, channel: "text" | "thought", length: number, at: number): void {
    if (length <= 0) return;
    const entry = this.session(sessionId);
    // A finished (reported) window is closed: a chunk after it belongs to a request
    // whose start was not seen.
    if (!entry.segment || entry.segment.reportedAt !== null) entry.segment = emptySegment(null);
    const segment = entry.segment;
    if (segment.firstChunkAt === null) segment.firstChunkAt = at;
    segment.lastChunkAt = Math.max(segment.lastChunkAt, at);
    if (channel === "thought") segment.thoughtChars += length;
    else segment.textChars += length;
  }

  /** The provider's count for a request: the exact reading. Returns it, or null. */
  usage(sessionId: string, fact: ZaicodeTokenUsageFact, at: number): ZaicodeTokenRateReading | null {
    const entry = this.session(sessionId);
    const segment = entry.segment;
    if (!segment || segment.firstChunkAt === null) return null; // nothing streamed: no generation window
    if (fact.requestId && segment.requestId && fact.requestId !== segment.requestId) return null;
    segment.outputTokens += Math.max(0, fact.outputTokens);
    segment.reasoningTokens += Math.max(0, fact.reasoningTokens ?? 0);
    const reportedAt = Math.max(at, segment.lastChunkAt);
    segment.reportedAt = reportedAt;
    const hiddenReasoning = segment.thoughtChars === 0 ? Math.min(segment.reasoningTokens, segment.outputTokens) : 0;
    const tokens = segment.outputTokens - hiddenReasoning;
    const durationMs = reportedAt - segment.firstChunkAt;
    if (tokens <= 0 || durationMs < ZAICODE_TOKEN_RATE_MIN_WINDOW_MS) return null;
    // Calibrate the live estimate: characters per token of this session's model.
    // With a reasoning count, only answer text against answer tokens (streamed
    // thought may be a summary, not the reasoning itself); without one, all of it.
    const calibration =
      segment.reasoningTokens > 0
        ? { chars: segment.textChars, tokens: segment.outputTokens - segment.reasoningTokens }
        : { chars: segment.textChars + segment.thoughtChars, tokens: segment.outputTokens };
    if (calibration.chars > 0 && calibration.tokens > 0) {
      const ratio = calibration.chars / calibration.tokens;
      entry.charsPerToken = Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, ratio));
    }
    entry.last = { tokensPerSecond: (tokens * 1000) / durationMs, estimated: false, tokens, durationMs };
    return entry.last;
  }

  /**
   * The turn is over: no live estimate any more. The last exact reading stays;
   * a request the provider never counted leaves its estimate (over its own
   * stream, not including the idle time after it), still marked as one.
   */
  turnEnded(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const segment = entry.segment;
    if (segment && segment.reportedAt === null && segment.firstChunkAt !== null) {
      const estimate = this.read(sessionId, segment.lastChunkAt);
      if (estimate?.estimated) entry.last = estimate;
    }
    entry.segment = null;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** What the meter shows now: the live estimate while a request streams, else the last exact reading. */
  read(sessionId: string, now: number): ZaicodeTokenRateReading | null {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    const segment = entry.segment;
    if (segment && segment.reportedAt === null && segment.firstChunkAt !== null) {
      const durationMs = Math.max(segment.lastChunkAt, now) - segment.firstChunkAt;
      const chars = segment.textChars + segment.thoughtChars;
      if (durationMs >= ZAICODE_TOKEN_RATE_MIN_LIVE_MS && chars > 0) {
        const tokens = chars / entry.charsPerToken;
        return { tokensPerSecond: (tokens * 1000) / durationMs, estimated: true, tokens, durationMs };
      }
    }
    return entry.last;
  }

  /** True while a request of the session streams and has no provider count yet. */
  streaming(sessionId: string): boolean {
    const segment = this.sessions.get(sessionId)?.segment;
    return Boolean(segment && segment.reportedAt === null && segment.firstChunkAt !== null);
  }
}

/** "42 tok/s", "7.5 tok/s"; an estimate is prefixed with "~". */
export function formatZaicodeTokenRate(reading: ZaicodeTokenRateReading): string {
  const value = reading.tokensPerSecond;
  const shown = value < 10 ? (Math.round(value * 10) / 10).toFixed(1) : String(Math.round(value));
  return `${reading.estimated ? "~" : ""}${shown} tok/s`;
}

// --- the app's one tracker, with change notification for React -------------

type Listener = () => void;

class ZaicodeTokenRateStore {
  readonly tracker = new ZaicodeTokenRateTracker();
  private readonly listeners = new Set<Listener>();
  private version = 0;
  private lastNotifyAt = 0;
  private pending: ReturnType<typeof setTimeout> | null = null;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  /** Immediate notification (a request reported, a turn ended). */
  notify(): void {
    if (this.pending) {
      clearTimeout(this.pending);
      this.pending = null;
    }
    this.lastNotifyAt = Date.now();
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /** Throttled notification for streamed chunks: one render per NOTIFY_INTERVAL_MS at most. */
  notifySoon(): void {
    if (this.pending) return;
    const wait = Math.max(0, NOTIFY_INTERVAL_MS - (Date.now() - this.lastNotifyAt));
    if (wait === 0) {
      this.notify();
      return;
    }
    this.pending = setTimeout(() => {
      this.pending = null;
      this.notify();
    }, wait);
  }
}

export const zaicodeTokenRate = new ZaicodeTokenRateStore();

export function recordZaicodeTokenRequestStarted(sessionId: string, requestId: string): void {
  zaicodeTokenRate.tracker.requestStarted(sessionId, requestId);
}

export function recordZaicodeTokenChunk(
  sessionId: string,
  channel: "text" | "thought",
  length: number,
  at: number,
): void {
  zaicodeTokenRate.tracker.chunk(sessionId, channel, length, at);
  zaicodeTokenRate.notifySoon();
}

export function recordZaicodeTokenUsage(sessionId: string, fact: ZaicodeTokenUsageFact, at: number): void {
  if (zaicodeTokenRate.tracker.usage(sessionId, fact, at)) zaicodeTokenRate.notify();
}

export function recordZaicodeTokenTurnEnded(sessionId: string): void {
  zaicodeTokenRate.tracker.turnEnded(sessionId);
  zaicodeTokenRate.notify();
}

/**
 * One runtime telemetry fact into the meter (every session, foreground or not,
 * so a session that worked in the background shows its rate when opened).
 * Output streamed for a tool or subagent (parentToolCallId) is not the model's.
 */
export function feedZaicodeTokenRate(fact: ConversationTelemetryFact, receivedAt: number): void {
  switch (fact.kind) {
    case "model.request.status":
      if (fact.status === "model_request_started") recordZaicodeTokenRequestStarted(fact.sessionId, fact.requestId);
      return;
    case "stream.chunk":
      if (fact.parentToolCallId) return;
      recordZaicodeTokenChunk(fact.sessionId, fact.channel, fact.chunkLength, receivedAt);
      return;
    case "usage.delta":
      recordZaicodeTokenUsage(
        fact.sessionId,
        { requestId: fact.requestId, outputTokens: fact.outputTokens, reasoningTokens: fact.reasoningTokens },
        receivedAt,
      );
      return;
    case "turn.terminal":
      recordZaicodeTokenTurnEnded(fact.sessionId);
      return;
    default:
      return;
  }
}

/** The meter's reading for a session, re-read on every (throttled) change. */
export function useZaicodeTokenRate(sessionId: string | null | undefined): ZaicodeTokenRateReading | null {
  useSyncExternalStore(zaicodeTokenRate.subscribe, zaicodeTokenRate.getVersion, zaicodeTokenRate.getVersion);
  return sessionId ? zaicodeTokenRate.tracker.read(sessionId, Date.now()) : null;
}
