import { useState } from "react";
import {
  rankToolLatencyEvents,
  toolLatencySessionBreakdown,
  type RankedToolLatencyEvent,
  type ToolLatencySessionSummary,
} from "@zcode/shared";
import type { IZCodeSessionService, ZCodeTaskTarget } from "@zcode/services";

const duration = (ms: number) => ms >= 60_000
  ? `${(ms / 60_000).toFixed(1)} min`
  : ms >= 1_000 ? `${(ms / 1_000).toFixed(1)} s` : `${Math.round(ms)} ms`;

export function ConversationTimingBreakdown({ service, target }: {
  service: Pick<IZCodeSessionService, "readSession">;
  target: ZCodeTaskTarget;
}) {
  const [summary, setSummary] = useState<ToolLatencySessionSummary>();
  const [slowest, setSlowest] = useState<readonly RankedToolLatencyEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function load() {
    if (loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const source = await service.readSession({
        ...target, repairImportedHistory: false, runtimePolicy: "existing-only",
      });
      if (source.session.sessionId !== target.sessionId ||
          source.session.workspace.workspacePath !== target.workspacePath ||
          (source.session.workspace.workspaceIdentity &&
            source.session.workspace.workspaceIdentity !== target.workspaceIdentity)) {
        setFailed(true);
        return;
      }
      const breakdown = toolLatencySessionBreakdown(source.messages);
      setSummary(breakdown.summary);
      setSlowest(rankToolLatencyEvents(breakdown.turns, 5));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <details
      className="mb-2 text-ui-xs tabular-nums text-[var(--color-foreground-subtle)]"
      onToggle={(event) => {
        if (event.target === event.currentTarget && event.currentTarget.open) void load();
      }}
    >
      <summary className="cursor-pointer">TIME BREAKDOWN</summary>
      {loading ? <p role="status">Reading recorded timing…</p> : null}
      {failed ? <p role="status">Timing is unavailable for this session.</p> : null}
      {summary ? (
        <div className="space-y-1 py-1">
          <div>Observed turn wall time {duration(summary.elapsedMs)}</div>
          <div>Tool wall time {duration(summary.toolExecutionMs)}</div>
          <div>Cumulative tool duration {duration(summary.cumulativeToolExecutionMs)}</div>
          <div>Unattributed {duration(summary.unattributedMs)} · {(summary.coverage * 100).toFixed(1)}% measured</div>
          <details>
            <summary className="cursor-pointer">TOP BOTTLENECKS</summary>
            <ul className="space-y-1">
              {summary.stageTotals.filter(({ stage }) => stage !== "unattributed").slice(0, 5).map(({ stage, ms }) => (
                <li key={stage} className="flex justify-between gap-2">
                  <span>{stage.replaceAll("_", " ")}</span>
                  <span>{duration(ms)}</span>
                </li>
              ))}
            </ul>
            {slowest.length > 0 ? (
              <div data-testid="timing-slowest-events" className="mt-1">
                <div className="text-foreground-subtlest">Slowest events</div>
                <ul className="space-y-1">
                  {slowest.map((event) => (
                    <li key={event.id} className="flex justify-between gap-2">
                      <span className="min-w-0 truncate" title={`${event.name} · ${event.id}`}>
                        {event.name}
                        {event.status && event.status !== "completed" ? ` · ${event.status}` : ""}
                      </span>
                      <span>{event.durationMs === null ? "open" : duration(event.durationMs)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </details>
        </div>
      ) : null}
    </details>
  );
}
