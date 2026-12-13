/** T-619: Host-backed bounded durable NDJSON History panel. */

import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeDirectorHistoryCategory,
  ZaicodeDirectorHistoryPage,
} from "@zcode/shared";
import {
  DIRECTOR_HISTORY_FILTERS,
  adaptHostDirectorHistoryPage,
  projectDirectorHistory,
  type DirectorHistoryFilter,
} from "./zaicodeDirectorHistory.js";
import { CopyableId } from "./ZaicodeDirectorConsolePanels.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { DirectorLiveLane, DirectorLiveProjection } from "./zaicodeDirectorLiveProjection.js";

/** What the link to the Host means for a reader; the exact state stays in the hint. */
const LINK_LABELS: Record<string, string> = {
  HOST_ATTACHED: "settings.mcp.plugin.connected",
  HOST_REATTACHED: "settings.mcp.plugin.connected",
  SNAPSHOT_RESTORED: "zaicode.settings.routerSubscriptions.upToDate",
  EVENT_REPLAY_COMPLETE: "zaicode.settings.routerSubscriptions.upToDate",
  RECONNECTING: "zaicode.director.link.reconnecting",
  HOST_DISCONNECTED: "settings.mcp.plugin.disconnected",
  SNAPSHOT_UNAVAILABLE: "zaicode.sharedLimits.status.unavailable",
};

export function DirectorConsoleChrome({
  tabs,
  activeTab,
  onSelectTab,
  projection,
  hostIdentityText,
  effectiveLifecycle,
  disconnected,
  lastRefreshedText,
  lastProgressText,
  error,
  onRefreshNow,
  onOpenWindow,
}: {
  tabs: readonly string[];
  activeTab: string;
  onSelectTab: (tab: string) => void;
  projection: DirectorLiveProjection;
  hostIdentityText: string;
  effectiveLifecycle: string;
  disconnected: boolean;
  lastRefreshedText: string;
  lastProgressText: string;
  error: string | null;
  onRefreshNow: () => void;
  /** Optional opt-in pop-out button to open the singleton Director Electron window attached to the same Host. */
  onOpenWindow?: (() => void) | null;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    <>
      <header className="border border-border bg-surface px-2 py-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-ui-lg font-semibold text-[#f0c040]">{fmt("zaicode.director.history.title")}</h1>
          <div className="flex flex-wrap items-center gap-2 text-ui-sm">
            <span
              className={`border px-2 py-0.5 font-mono ${effectiveLifecycle === "HOST_DISCONNECTED" || effectiveLifecycle === "SNAPSHOT_UNAVAILABLE" ? "border-destructive text-destructive" : "border-[#a06a20] bg-[#2b2111] text-[#f0c040]"}`}
              data-testid="director-host-lifecycle"
              title={effectiveLifecycle}
            >
              {LINK_LABELS[effectiveLifecycle] ? fmt(LINK_LABELS[effectiveLifecycle]) : effectiveLifecycle}
            </span>
            {onOpenWindow ? (
              <button
                type="button"
                className="border border-[#a06a20] bg-[#2b2111] px-2 py-0.5 text-[#f0c040]"
                onClick={onOpenWindow}
                data-testid="director-open-window"
              >
                {fmt("zaicode.director.history.openWindow")}
              </button>
            ) : null}
            <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={onRefreshNow} data-testid="director-live-refresh">{fmt("zaicode.director.history.refresh")}</button>
          </div>
        </div>
        <p className="mt-1 break-words text-ui-sm text-foreground-subtlest" data-testid="director-host-identity">
          {fmt("zaicode.director.history.hostLine", { host: hostIdentityText, snapshot: lastRefreshedText, progress: lastProgressText, campaigns: projection.campaignIds.length || fmt("zaicode.director.history.noneValue"), models: projection.modelIds.join(", ") || fmt("zaicode.director.history.unknownValue"), watching: projection.lanes.length, blocked: projection.blockedProjects })}
        </p>
        <p className="mt-1 break-words text-ui-sm text-foreground-subtlest" data-testid="director-admission-summary">
          {fmt("zaicode.director.history.concurrencyLine", { mode: projection.concurrencyMode ?? fmt("zaicode.director.history.noneValue"), limit: projection.concurrencyMixed ? "mixed" : projection.concurrencyLimit === null ? "∞" : projection.concurrencyLimit, enabled: projection.enabledProjectCount, queued: projection.eligibleQueued, blocked: projection.providerBlocked })}
          {projection.adaptiveUnmeasured ? fmt("zaicode.director.history.adaptiveNote") : ""}
        </p>
        <details className="mt-1 text-ui-caption" data-testid="director-host-details">
          <summary className="cursor-pointer text-foreground-subtlest">{fmt("zaicode.director.history.technicalDetails")}</summary>
          <div className="mt-1 grid grid-cols-1 gap-1 md:grid-cols-2">
            {projection.campaignIds.map((campaignId) => (
              <CopyableId key={campaignId} label={fmt("zaicode.director.console.campaign")} value={campaignId} />
            ))}
            {projection.modelIds.map((modelId) => (
              <CopyableId key={modelId} label={fmt("zaicode.director.console.model")} value={modelId} />
            ))}
          </div>
        </details>
        {error ? <p className="mt-1 break-words text-ui-sm text-destructive" data-testid="director-live-error">{error}</p> : null}
        {disconnected ? <p className="mt-1 text-ui-sm text-amber-500" data-testid="director-stale-warning">{fmt("zaicode.director.history.staleWarning")}</p> : null}
      </header>

      <nav className="flex flex-wrap gap-1" data-testid="director-live-tabs">
        {tabs.map((name) => (
          <button
            key={name}
            type="button"
            className={`border px-2 py-1 text-ui-sm ${activeTab === name ? "border-[#a06a20] bg-[#2b2111] text-[#f0c040]" : "border-border bg-surface"}`}
            onClick={() => onSelectTab(name)}
            data-testid={`director-live-tab-${name.toLowerCase()}`}
          >
            {fmt(`zaicode.director.tab.${name}`)}
          </button>
        ))}
      </nav>

      {/* One line of numbers, not seven tiles: the band is pinned, so its height is taken from every tab. */}
      <section className="flex flex-wrap gap-x-4 gap-y-0.5 border border-border bg-surface px-2 py-1 text-ui-sm" data-testid="director-live-counters">
        {([
          ["zaicode.director.history.counterHistorical", projection.historicalIterations],
          ["zaicode.director.history.counterOpen", projection.openIterations],
          ["zaicode.director.history.counterWorker", projection.activeWorkerJobs],
          ["zaicode.director.history.counterModel", projection.activeModelRequests],
          ["zaicode.director.history.counterWaitingAudits", projection.waitingAudits],
          ["zaicode.director.history.counterWaitingExecutors", projection.waitingExecutors],
          ["zaicode.director.history.counterUnconfirmed", projection.unconfirmed],
        ] as const).map(([labelId, value]) => (
          <span key={labelId} className={value ? "" : "text-foreground-subtlest"}>
            {fmt(labelId)} <b className="font-semibold">{value}</b>
          </span>
        ))}
      </section>
    </>
  );
}

export function historyFilterToCategory(filter: DirectorHistoryFilter): ZaicodeDirectorHistoryCategory {
  return filter;
}

export function DirectorHistoryPanel({
  hostPage,
  campaigns,
  lanes,
  filter,
  workspaceKey,
  order,
  page,
  pageSize,
  loading,
  error,
  onFilterChange,
  onWorkspaceKeyChange,
  onOrderChange,
  onPageChange,
  onPageSizeChange,
}: {
  hostPage: ZaicodeDirectorHistoryPage | null;
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
  lanes: readonly DirectorLiveLane[];
  filter: DirectorHistoryFilter;
  workspaceKey: string;
  order: "newest" | "oldest";
  page: number;
  pageSize: number;
  loading: boolean;
  error: string | null;
  onFilterChange: (next: DirectorHistoryFilter) => void;
  onWorkspaceKeyChange: (next: string) => void;
  onOrderChange: (next: "newest" | "oldest") => void;
  onPageChange: (next: number) => void;
  onPageSizeChange: (next: number) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const view = hostPage
    ? adaptHostDirectorHistoryPage(hostPage)
    : projectDirectorHistory(campaigns, {
        filter,
        workspaceKey: workspaceKey || undefined,
        order,
        page,
        pageSize,
      });
  const projectChoices = [
    ...new Map(lanes.map((lane) => [lane.workspaceKey, lane.projectName])).entries(),
  ];

  return (
    <section className="border border-border bg-surface p-2" data-testid="director-live-history">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-ui-sm font-medium">
          {fmt("zaicode.director.history.titleEvents", { total: view.total })} {hostPage ? fmt("zaicode.director.history.ndjsonStore") : fmt("zaicode.director.history.snapshotFallback")}{" "}
          {loading ? fmt("zaicode.director.console.loadingSuffix") : ""}
        </h2>
        <div className="flex flex-wrap items-center gap-1 text-ui-xs">
          <select
            className="border border-border bg-background px-1 py-0.5"
            value={workspaceKey}
            onChange={(event) => onWorkspaceKeyChange(event.target.value)}
            data-testid="director-history-workspace"
          >
            <option value="">{fmt("zaicode.director.console.allProjects")}</option>
            {projectChoices.map(([key, name]) => (
              <option key={key} value={key}>{name}</option>
            ))}
          </select>
          <button
            type="button"
            className="border border-border bg-background px-2 py-0.5"
            onClick={() => onOrderChange(order === "newest" ? "oldest" : "newest")}
            data-testid="director-history-order"
          >
            {fmt("zaicode.director.history.orderToggle", { order })}
          </button>
          <select
            className="border border-border bg-background px-1 py-0.5"
            value={String(pageSize)}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}
            data-testid="director-history-pagesize"
          >
            <option value="20">{fmt("zaicode.director.history.perPage", { size: 20 })}</option>
            <option value="50">{fmt("zaicode.director.history.perPage", { size: 50 })}</option>
            <option value="100">{fmt("zaicode.director.history.perPage", { size: 100 })}</option>
          </select>
        </div>
      </div>

      {error ? <p className="mb-2 text-ui-xs text-destructive">{error}</p> : null}

      <div className="mb-2 flex flex-wrap gap-1">
        {DIRECTOR_HISTORY_FILTERS.map((item) => (
          <button
            key={item}
            type="button"
            className={`border px-2 py-1 text-ui-xs ${filter === item ? "border-[#a06a20] bg-[#2b2111] text-[#f0c040]" : "border-border bg-background"}`}
            onClick={() => onFilterChange(item)}
            data-testid={`director-history-filter-${item.toLowerCase()}`}
          >
            {item}
          </button>
        ))}
      </div>

      <ol className="grid gap-1">
        {view.entries.map((entry) => (
          <li key={entry.eventId} className="border-l-2 border-border pl-2 text-ui-xs" data-testid="director-history-entry">
            <span className="break-words">
              {entry.at} · {entry.project} · {entry.kind} · {entry.state}
              {entry.modelIdentity ? ` · ${entry.modelIdentity}` : ""}
            </span>
            <span className="block break-all text-foreground-subtlest">
              {entry.eventId} · {entry.campaignId} · {entry.ticketId ?? fmt("zaicode.director.history.noWorkItem")}
              {entry.jobId ? fmt("zaicode.director.history.jobSuffix", { job: entry.jobId }) : ""}
            </span>
            {entry.evidence.length > 0 ? (
              <span className="block break-words text-foreground-subtlest">
                {entry.evidence.join(" | ")}
              </span>
            ) : null}
          </li>
        ))}
      </ol>
      {view.total === 0 ? (
        <p className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.director.history.noEventsMatch")}</p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-2 text-ui-xs">
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page <= 1}
          onClick={() => onPageChange(1)}
          data-testid="director-history-first"
        >
          {order === "newest" ? fmt("zaicode.director.history.newestPage") : fmt("zaicode.director.history.firstPage")}
        </button>
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page <= 1}
          onClick={() => onPageChange(view.page - 1)}
          data-testid="director-history-prev"
        >
          {fmt("zaicode.director.history.previous")}
        </button>
        <span>
          {fmt("zaicode.director.history.pageOf", { page: view.page, pages: view.pageCount })}
        </span>
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page >= view.pageCount}
          onClick={() => onPageChange(view.page + 1)}
          data-testid="director-history-next"
        >
          {fmt("zaicode.director.history.next")}
        </button>
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page >= view.pageCount}
          onClick={() => onPageChange(view.pageCount)}
          data-testid="director-history-last"
        >
          {order === "newest" ? fmt("zaicode.director.history.oldestPage") : fmt("zaicode.director.history.lastPage")}
        </button>
      </div>
    </section>
  );
}
