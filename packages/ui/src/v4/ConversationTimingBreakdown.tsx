import { useState } from "react";
import {
  rankToolLatencyEvents,
  toolLatencySessionBreakdown,
  type RankedToolLatencyEvent,
  type ToolLatencySessionSummary,
} from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { IZCodeSessionService, ZCodeTaskTarget } from "@zcode/services";

const duration = (ms: number) => ms >= 60_000
  ? `${(ms / 60_000).toFixed(1)} min`
  : ms >= 1_000 ? `${(ms / 1_000).toFixed(1)} s` : `${Math.round(ms)} ms`;

export function ConversationTimingBreakdown({ service, target }: {
  service: Pick<IZCodeSessionService, "readSession">;
  target: ZCodeTaskTarget;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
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
      <summary className="cursor-pointer">{fmt("zaicode.timeBreakdown.title")}</summary>
      {loading ? <p role="status">{fmt("zaicode.timeBreakdown.reading")}</p> : null}
      {failed ? <p role="status">{fmt("zaicode.timeBreakdown.unavailable")}</p> : null}
      {summary ? (
        <div className="space-y-1 py-1">
          <div>{fmt("zaicode.timeBreakdown.turnWall", { time: duration(summary.elapsedMs) })}</div>
          <div>{fmt("zaicode.timeBreakdown.toolWall", { time: duration(summary.toolExecutionMs) })}</div>
          <div>{fmt("zaicode.timeBreakdown.toolTotal", { time: duration(summary.cumulativeToolExecutionMs) })}</div>
          <div>{fmt("zaicode.timeBreakdown.unattributed", { time: duration(summary.unattributedMs), percent: (summary.coverage * 100).toFixed(1) })}</div>
          <details>
            <summary className="cursor-pointer">{fmt("zaicode.timeBreakdown.bottlenecks")}</summary>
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
                <div className="text-foreground-subtlest">{fmt("zaicode.timeBreakdown.slowest")}</div>
                <ul className="space-y-1">
                  {slowest.map((event) => (
                    <li key={event.id} className="flex justify-between gap-2">
                      <span className="min-w-0 truncate" title={`${event.name} · ${event.id}`}>
                        {event.name}
                        {event.status && event.status !== "completed" ? ` · ${event.status}` : ""}
                      </span>
                      <span>{event.durationMs === null ? fmt("zaicode.timeBreakdown.open") : duration(event.durationMs)}</span>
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
