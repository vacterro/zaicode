import { useEffect, useState } from "react";
import { emptyZaicodeStatsTotals, type ZaicodeStatsTotals } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZAICODE_USAGE_SCOPE_LABEL_ID,
  ZAICODE_USAGE_SCOPES,
  zaicodeScopeIsEmpty,
  zaicodeScopeRequest,
  zaicodeScopeSessionLabel,
  zaicodeScopeSummaryValues,
  type ZaicodeUsageScopeId,
} from "./zaicodeUsageScope.js";

interface ScopeOption {
  key: string;
  label: string;
}

/**
 * REQ-012: usage attribution picker. Global / project / session slices all
 * come from recorded (project, session_id) attribution via getScopeTotals;
 * the picker only lists keys that actually appear in storage. Router-wide
 * usage stays on the Usage page — this panel is locally recorded usage.
 */
export function ZaicodeUsageScope() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const { zaicodeStatsService } = useServices();
  const [scope, setScope] = useState<ZaicodeUsageScopeId>("global");
  const [projects, setProjects] = useState<ScopeOption[]>([]);
  const [sessions, setSessions] = useState<{ id: string; label: string; project: string | null }[]>([]);
  const [project, setProject] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [totals, setTotals] = useState<ZaicodeStatsTotals | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Scope keys come from storage, newest first; the first key preselects so no tab is a dead end.
  useEffect(() => {
    if (!zaicodeStatsService) return;
    let disposed = false;
    void Promise.all([zaicodeStatsService.getScopeProjects(), zaicodeStatsService.getScopeSessions(null)])
      .then(([projectRows, sessionRows]) => {
        if (disposed) return;
        setProjects(projectRows.map((row) => ({ key: row.project, label: fmt("zaicode.home.scope.projectOption", { project: row.project, events: row.events }) })));
        setSessions(sessionRows.map((row) => ({ id: row.sessionId, label: zaicodeScopeSessionLabel(row.sessionId, row.project), project: row.project })));
        setProject((current) => current ?? projectRows[0]?.project ?? null);
        setSessionId((current) => current ?? sessionRows[0]?.sessionId ?? null);
      })
      .catch((fetchError: unknown) => {
        if (!disposed) setError(fetchError instanceof Error ? fetchError.message : String(fetchError));
      });
    return () => {
      disposed = true;
    };
  }, [zaicodeStatsService]);

  useEffect(() => {
    const request = zaicodeScopeRequest(scope, { project, sessionId });
    if (!zaicodeStatsService || !request) {
      setTotals(null);
      return;
    }
    let disposed = false;
    setLoading(true);
    zaicodeStatsService
      .getScopeTotals(request.project, request.sessionId)
      .then((value) => {
        if (!disposed) {
          setTotals(value);
          setError(null);
        }
      })
      .catch((fetchError: unknown) => {
        if (!disposed) {
          setTotals(null);
          setError(fetchError instanceof Error ? fetchError.message : String(fetchError));
        }
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [zaicodeStatsService, scope, project, sessionId]);

  if (!zaicodeStatsService) return null;
  const shown = totals ?? emptyZaicodeStatsTotals();
  return (
    <div className="flex flex-col gap-1 border-t border-border/70 pt-1" data-zaicode-usage-scope>
      <span role="group" aria-label={fmt("zaicode.home.scope.usageScope")} className="flex gap-px">
        {ZAICODE_USAGE_SCOPES.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={scope === value}
            className={cn(
              "border px-1",
              scope === value
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] text-foreground"
                : "border-border hover:text-foreground",
            )}
            onClick={() => setScope(value)}
          >
            {fmt(ZAICODE_USAGE_SCOPE_LABEL_ID[value])}
          </button>
        ))}
      </span>
      {scope !== "global" && (
        <span className="flex flex-wrap items-center gap-1">
          <select
            aria-label={scope === "project" ? fmt("zaicode.home.scope.projectScope") : fmt("zaicode.home.scope.sessionProjectFilter")}
            className="border border-border bg-background px-1"
            value={project ?? ""}
            onChange={(event) => {
              setProject(event.target.value || null);
              setSessionId(null);
            }}
          >
            {scope === "session" && <option value="">{fmt("zaicode.home.scope.allProjects")}</option>}
            {projects.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
          {scope === "session" && (
            <select
              aria-label={fmt("zaicode.home.scope.sessionScope")}
              className="border border-border bg-background px-1"
              value={sessionId ?? ""}
              onChange={(event) => setSessionId(event.target.value || null)}
            >
              {sessions
                .filter((row) => !project || row.project === project)
                .map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.label}
                  </option>
                ))}
            </select>
          )}
        </span>
      )}
      <span className="text-foreground" title={fmt("zaicode.home.scope.summary", zaicodeScopeSummaryValues(shown))}>
        {loading ? fmt("zaicode.home.scope.reading") : fmt("zaicode.home.scope.summary", zaicodeScopeSummaryValues(shown))}
      </span>
      {error ? (
        <span className="text-foreground-subtle">{fmt("zaicode.home.scope.unavailable", { error })}</span>
      ) : (
        totals &&
        zaicodeScopeIsEmpty(totals) && (
          <span className="text-foreground-subtle">{fmt("zaicode.home.scope.emptyNote")}</span>
        )
      )}
      <span className="text-[10px] text-foreground-subtlest">
        {fmt("zaicode.home.scope.localNote")}
      </span>
    </div>
  );
}
