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
import type { DirectorLiveLane, DirectorLiveProjection } from "./zaicodeDirectorLiveProjection.js";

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
  return (
    <>
      <header className="border border-border bg-surface p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-ui-lg font-semibold text-[#f0c040]">AI DIRECTOR · LIVE CONSOLE</h1>
          <div className="flex flex-wrap items-center gap-2 text-ui-sm">
            <span
              className={`border px-2 py-0.5 font-mono ${effectiveLifecycle === "HOST_DISCONNECTED" || effectiveLifecycle === "SNAPSHOT_UNAVAILABLE" ? "border-destructive text-destructive" : "border-[#a06a20] bg-[#2b2111] text-[#f0c040]"}`}
              data-testid="director-host-lifecycle"
            >
              {effectiveLifecycle}
            </span>
            {onOpenWindow ? (
              <button
                type="button"
                className="border border-[#a06a20] bg-[#2b2111] px-2 py-0.5 text-[#f0c040]"
                onClick={onOpenWindow}
                data-testid="director-open-window"
              >
                Open Window
              </button>
            ) : null}
            <button type="button" className="border border-border bg-background px-2 py-0.5" onClick={onRefreshNow} data-testid="director-live-refresh">Refresh</button>
          </div>
        </div>
        <p className="mt-1 break-words text-ui-sm text-foreground-subtlest" data-testid="director-host-identity">
          Host: {hostIdentityText} · Snapshot: {lastRefreshedText} · Last verified progress: {lastProgressText} · Campaigns: {projection.campaignIds.length || "none"} · Models: {projection.modelIds.join(", ") || "unknown"} · Watching: {projection.lanes.length} · Blocked: {projection.blockedProjects}
        </p>
        <p className="mt-1 break-words text-ui-sm text-foreground-subtlest" data-testid="director-admission-summary">
          Concurrency: {projection.concurrencyMode ?? "none"} · effective limit {projection.concurrencyMixed ? "mixed" : projection.concurrencyLimit === null ? "∞" : projection.concurrencyLimit} · enabled projects {projection.enabledProjectCount} · eligible queued {projection.eligibleQueued} · provider-blocked {projection.providerBlocked}
          {projection.adaptiveUnmeasured ? " · adaptive mode has no local resource telemetry yet, so admission is currently unlimited" : ""}
        </p>
        <details className="mt-1 border border-border bg-background p-1.5 text-ui-caption" data-testid="director-host-details">
          <summary className="cursor-pointer">Technical details (campaign IDs, models)</summary>
          <div className="mt-1 grid grid-cols-1 gap-1 md:grid-cols-2">
            {projection.campaignIds.map((campaignId) => (
              <CopyableId key={campaignId} label="campaign" value={campaignId} />
            ))}
            {projection.modelIds.map((modelId) => (
              <CopyableId key={modelId} label="model" value={modelId} />
            ))}
          </div>
        </details>
        {error ? <p className="mt-1 break-words text-ui-sm text-destructive" data-testid="director-live-error">{error}</p> : null}
        {disconnected ? <p className="mt-1 text-ui-sm text-amber-500" data-testid="director-stale-warning">Showing last verified Host snapshot (stale). Active execution claims are paused until Host reconnects.</p> : null}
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
            {name}
          </button>
        ))}
      </nav>

      <section className="grid grid-cols-2 gap-2 md:grid-cols-4 lg:grid-cols-7" data-testid="director-live-counters">
        {[
          ["HISTORICAL ITERATIONS", projection.historicalIterations],
          ["OPEN ITERATIONS", projection.openIterations],
          ["ACTIVE WORKER JOBS", projection.activeWorkerJobs],
          ["ACTIVE MODEL REQUESTS", projection.activeModelRequests],
          ["WAITING AUDITS", projection.waitingAudits],
          ["WAITING EXECUTORS", projection.waitingExecutors],
          ["UNCONFIRMED", projection.unconfirmed],
        ].map(([label, value]) => (
          <div key={String(label)} className="border border-border bg-surface p-2">
            <div className="text-ui-caption text-foreground-subtlest">{label}</div>
            <div className="text-ui-lg font-semibold">{value}</div>
          </div>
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
          DURABLE HISTORY · {view.total} events {hostPage ? "(NDJSON store)" : "(snapshot fallback)"}{" "}
          {loading ? "(loading…)" : ""}
        </h2>
        <div className="flex flex-wrap items-center gap-1 text-ui-xs">
          <select
            className="border border-border bg-background px-1 py-0.5"
            value={workspaceKey}
            onChange={(event) => onWorkspaceKeyChange(event.target.value)}
            data-testid="director-history-workspace"
          >
            <option value="">All projects</option>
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
            Order: {order}
          </button>
          <select
            className="border border-border bg-background px-1 py-0.5"
            value={String(pageSize)}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}
            data-testid="director-history-pagesize"
          >
            <option value="20">20 / page</option>
            <option value="50">50 / page</option>
            <option value="100">100 / page</option>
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
              {entry.eventId} · {entry.campaignId} · {entry.ticketId ?? "no work item"}
              {entry.jobId ? ` · job ${entry.jobId}` : ""}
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
        <p className="text-ui-xs text-foreground-subtlest">No recorded events match this filter.</p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-2 text-ui-xs">
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page <= 1}
          onClick={() => onPageChange(1)}
          data-testid="director-history-first"
        >
          {order === "newest" ? "Newest" : "First"}
        </button>
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page <= 1}
          onClick={() => onPageChange(view.page - 1)}
          data-testid="director-history-prev"
        >
          Previous
        </button>
        <span>
          Page {view.page} / {view.pageCount}
        </span>
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page >= view.pageCount}
          onClick={() => onPageChange(view.page + 1)}
          data-testid="director-history-next"
        >
          Next
        </button>
        <button
          type="button"
          className="border border-border px-2 py-1"
          disabled={view.page >= view.pageCount}
          onClick={() => onPageChange(view.pageCount)}
          data-testid="director-history-last"
        >
          {order === "newest" ? "Oldest" : "Last"}
        </button>
      </div>
    </section>
  );
}
