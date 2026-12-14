import { useState } from "react";
import type {
  ZaicodeManagedSuitePhase,
  ZaicodeManagedSuiteUpdateInfo,
  ZaicodeUpdateComponent,
  ZaicodeUpdateComponentId,
  ZaicodeUpdateStatus,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  applyZaicodeUpdates,
  checkZaicodeUpdates,
  exportZaicodeDiagnostics,
  rollbackZaicodeUpdate,
  runZaicodeDoctor,
  setZaicodeUpdateAuto,
  useZaicodeUpdates,
  zaicodeUpdatesAvailable,
} from "@/zaicode/zaicodeUpdatesStore.js";
import { uiLocale } from "@/i18n/activeText.js";

/**
 * Settings -> ZAICODE -> Updates & Repair (T-134 / T-837):
 * - Managed consumer suites: signed OTA updates with explicit 12-state status,
 *   resumable download progress, safe next-restart activation, deliberate rollback,
 *   discoverable Repair ZAICODE, and sanitized diagnostics export.
 * - Developer checkouts: per-repository Git update checks & controls.
 */

const STATUS_TEXT_ID: Record<ZaicodeUpdateStatus, { labelId: string; tone: "good" | "news" | "warn" | "dim" | "bad" }> = {
  current: { labelId: "zaicode.settings.updates.statusCurrent", tone: "good" },
  available: { labelId: "zaicode.settings.updates.statusAvailable", tone: "news" },
  updated: { labelId: "zaicode.settings.updates.statusUpdated", tone: "good" },
  ahead: { labelId: "zaicode.settings.updates.statusAhead", tone: "dim" },
  diverged: { labelId: "zaicode.settings.updates.statusDiverged", tone: "warn" },
  "local-changes": { labelId: "zaicode.settings.updates.statusLocalChanges", tone: "warn" },
  missing: { labelId: "zaicode.settings.updates.statusMissing", tone: "dim" },
  offline: { labelId: "zaicode.settings.updates.statusOffline", tone: "warn" },
  failed: { labelId: "zaicode.settings.updates.statusFailed", tone: "bad" },
};

const MANAGED_PHASE_META: Record<ZaicodeManagedSuitePhase, { labelId: string; tone: "good" | "news" | "warn" | "dim" | "bad" }> = {
  "not-checked": { labelId: "zaicode.settings.updates.managed.phase.notChecked", tone: "dim" },
  checking: { labelId: "zaicode.settings.updates.managed.phase.checking", tone: "dim" },
  current: { labelId: "zaicode.settings.updates.managed.phase.current", tone: "good" },
  available: { labelId: "zaicode.settings.updates.managed.phase.available", tone: "news" },
  downloading: { labelId: "zaicode.settings.updates.managed.phase.downloading", tone: "news" },
  verifying: { labelId: "zaicode.settings.updates.managed.phase.verifying", tone: "news" },
  "ready-to-activate": { labelId: "zaicode.settings.updates.managed.phase.readyToActivate", tone: "news" },
  "activation-pending": { labelId: "zaicode.settings.updates.managed.phase.activationPending", tone: "warn" },
  updated: { labelId: "zaicode.settings.updates.managed.phase.updated", tone: "good" },
  "rollback-completed": { labelId: "zaicode.settings.updates.managed.phase.rollbackCompleted", tone: "warn" },
  offline: { labelId: "zaicode.settings.updates.managed.phase.offline", tone: "warn" },
  "service-unavailable": { labelId: "zaicode.settings.updates.managed.phase.serviceUnavailable", tone: "warn" },
  failed: { labelId: "zaicode.settings.updates.managed.phase.failed", tone: "bad" },
};

const TONE: Record<"good" | "news" | "warn" | "dim" | "bad", string> = {
  good: "text-[var(--color-success)]",
  news: "text-[var(--zaicode-highlight,var(--color-warning))]",
  warn: "text-[var(--color-warning)]",
  dim: "text-foreground-subtlest",
  bad: "text-[var(--color-destructive)]",
};

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ago(at: number | null, fmt: (id: string, values?: Record<string, string | number>) => string): string {
  if (!at) return fmt("zaicode.settings.updates.never");
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 1) return fmt("zaicode.settings.updates.justNow");
  if (minutes < 60) return fmt("zaicode.settings.updates.minAgo", { minutes });
  const hours = Math.round(minutes / 60);
  return hours < 48 ? fmt("zaicode.settings.updates.hAgo", { hours }) : new Date(at).toLocaleDateString(uiLocale());
}

function Row({
  entry,
  auto,
  busy,
  managed,
}: {
  entry: ZaicodeUpdateComponent;
  auto: boolean;
  busy: boolean;
  managed: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const status = STATUS_TEXT_ID[entry.status];
  return (
    <div className="flex flex-col gap-1 border-t border-border/60 py-2 first:border-t-0" data-zaicode-update-component={entry.id} data-status={entry.status}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-40 text-ui-sm text-foreground">{entry.title}</span>
        <span className="text-ui-xs tabular-nums text-foreground-subtle" title={entry.head ?? ""}>
          {entry.version !== "unknown" ? entry.version : ""}
          {entry.head ? ` · ${entry.head.slice(0, 8)}` : ""}
          {entry.branch ? ` · ${entry.branch}` : ""}
        </span>
        <span className={cn("text-ui-xs", TONE[status.tone])} title={entry.detail}>
          {busy ? fmt("zaicode.settings.updates.working") : fmt(status.labelId)}
        </span>
        <span className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1 text-ui-xs text-foreground-subtle" title={managed ? fmt("zaicode.settings.updates.byItselfTitle") : fmt("zaicode.settings.updates.devCheckoutTitle")}>
            <Switch checked={auto} onCheckedChange={(checked) => void setZaicodeUpdateAuto(entry.id, checked)} aria-label={fmt("zaicode.settings.updates.byItselfAria", { title: entry.title })} />
            {fmt("zaicode.settings.updates.byItself")}
          </label>
          <Button size="sm" variant="outline" disabled={busy || entry.status !== "available"} onClick={() => void applyZaicodeUpdates([entry.id])}>
            {fmt("zaicode.settings.updates.updateButton")}
          </Button>
        </span>
      </div>
      {entry.detail && entry.status !== "current" ? <p className="text-ui-xs text-foreground-subtlest">{entry.detail}</p> : null}
      {entry.subjects.length > 0 && entry.status === "available" ? (
        <ul className="ml-3 list-disc text-ui-xs text-foreground-subtle">
          {entry.subjects.map((line, index) => (
            <li key={index} className="truncate">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ManagedSuitePanel({
  suite,
  autoEnabled,
  busy,
  onToggleAuto,
}: {
  suite: ZaicodeManagedSuiteUpdateInfo;
  autoEnabled: boolean;
  busy: "check" | "update" | null;
  onToggleAuto: (enabled: boolean) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id: `zaicode.settings.updates.managed.${id}` }, values);
  const phaseMeta = MANAGED_PHASE_META[suite.phase];
  const canStage = !busy && suite.phase === "available";
  const progress = suite.downloadProgress;
  return (
    <div className="mt-2 flex flex-col gap-2 border-t border-border/60 pt-2" data-zaicode-managed-ota data-phase={suite.phase}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-xs">
        <span>
          <span className="text-foreground-subtle">{fmt("installed")} </span>
          <strong className="tabular-nums text-foreground">
            {fmt("versionGen", { version: suite.installedVersion, generation: suite.installedGeneration })}
          </strong>
        </span>
        <span>
          <span className="text-foreground-subtle">{fmt("latest")} </span>
          <strong className="tabular-nums text-foreground">
            {suite.latestVersion ? (suite.latestGeneration ? fmt("versionGen", { version: suite.latestVersion, generation: suite.latestGeneration }) : suite.latestVersion) : fmt("notChecked")}
          </strong>
        </span>
        <span className={cn("font-medium", TONE[phaseMeta.tone])} data-zaicode-ota-phase={suite.phase}>
          {intl.formatMessage({ id: phaseMeta.labelId })}
        </span>
      </div>
      {progress ? (
        <p className="text-ui-xs tabular-nums text-foreground-subtle">
          {fmt(progress.resumed ? "resumed" : "downloadingProgress")}{" "}
          {progress.percent !== null ? `${progress.percent}% ` : ""}
          ({formatMb(progress.downloadedBytes)}
          {progress.totalBytes ? ` / ${formatMb(progress.totalBytes)}` : ""})
        </p>
      ) : null}
      {suite.detail ? <p className="text-ui-xs text-foreground-subtle">{suite.detail}</p> : null}
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <label className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
          <Switch checked={autoEnabled} onCheckedChange={onToggleAuto} aria-label={fmt("autoAria")} />
          {fmt("autoLabel")}
        </label>
        <span className="ml-auto flex flex-wrap gap-2">
          <Button size="sm" disabled={!canStage} onClick={() => void applyZaicodeUpdates(["workspace", "app", "saipen", "saimail"])}>
            {fmt(busy === "update" ? "staging" : "stage")}
          </Button>
          {suite.canRollback ? (
            <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void rollbackZaicodeUpdate()}>
              {suite.rollbackVersion ? fmt("rollBackTo", { version: suite.rollbackVersion }) : fmt("rollBack")}
            </Button>
          ) : null}
        </span>
      </div>
      <div className="mt-1 grid grid-cols-1 gap-1 border-t border-border/40 pt-2 sm:grid-cols-2">
        {suite.components.map((comp) => (
          <div key={comp.id} className="flex items-center justify-between gap-2 text-ui-xs" data-zaicode-suite-component={comp.id}>
            <span className="text-foreground">{comp.title}</span>
            <span className="tabular-nums text-foreground-subtle">
              {comp.installedVersion}
              {comp.availableVersion && comp.availableVersion !== comp.installedVersion ? ` -> ${comp.availableVersion}` : ""}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ZaicodeUpdatesSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [showDetails, setShowDetails] = useState(false);

  const state = useZaicodeUpdates((store) => store.state);
  const error = useZaicodeUpdates((store) => store.error);
  const doctorBusy = useZaicodeUpdates((store) => store.doctorBusy);
  const doctorReport = useZaicodeUpdates((store) => store.doctorReport);
  const diagBusy = useZaicodeUpdates((store) => store.diagBusy);
  const diagResult = useZaicodeUpdates((store) => store.diagResult);

  if (!zaicodeUpdatesAvailable()) return null;
  const busy = state?.busy ?? null;
  const busyIds = new Set<ZaicodeUpdateComponentId>(state?.busyComponents ?? []);
  const ready = (state?.components ?? []).filter((entry) => entry.status === "available");
  const managedSuite = state?.managedSuite ?? null;
  const managedAutoOn = Boolean(state && Object.values(state.auto).some(Boolean));

  const toggleAllManagedAuto = (enabled: boolean) => {
    for (const id of ["workspace", "app", "saipen", "saimail"] as const) {
      void setZaicodeUpdateAuto(id, enabled);
    }
  };

  return (
    <section className="border border-border bg-card p-4" data-zaicode-updates>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.updates.title")}</h2>
        <span className="text-ui-xs text-foreground-subtlest">
          {fmt("zaicode.settings.updates.checkedLine", { ago: ago(state?.lastCheckAt ?? null, fmt) })}
          {state?.lastUpdateAt ? fmt("zaicode.settings.updates.lastUpdateSuffix", { ago: ago(state.lastUpdateAt, fmt) }) : ""}
        </span>
        <span className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" disabled={Boolean(busy) || !state?.installRoot} onClick={() => void checkZaicodeUpdates()}>
            {busy === "check" ? fmt("zaicode.settings.updates.checking") : fmt("zaicode.settings.updates.checkNow")}
          </Button>
          {!managedSuite ? (
            <Button size="sm" disabled={Boolean(busy) || ready.length === 0} onClick={() => void applyZaicodeUpdates(ready.map((entry) => entry.id))}>
              {busy === "update" ? fmt("zaicode.settings.updates.updating") : ready.length > 1 ? fmt("zaicode.settings.updates.updateAllCount", { count: ready.length }) : fmt("zaicode.settings.updates.updateAll")}
            </Button>
          ) : null}
        </span>
      </div>
      <p className="mt-1 text-ui-xs text-foreground-subtle">{fmt("zaicode.settings.updates.intro")}</p>
      {state && !state.managed && state.installRoot ? (
        <p className="mt-1 text-ui-xs text-[var(--color-warning)]">{fmt("zaicode.settings.updates.devCheckoutNote", { root: state.installRoot })}</p>
      ) : null}
      {state?.error || error ? <p className="mt-1 text-ui-xs text-[var(--color-destructive)]">{state?.error ?? error}</p> : null}

      {managedSuite ? (
        <ManagedSuitePanel suite={managedSuite} autoEnabled={managedAutoOn} busy={busy} onToggleAuto={toggleAllManagedAuto} />
      ) : (
        <div className="mt-2">
          {(state?.components ?? []).length === 0 ? (
            <p className="text-ui-xs text-foreground-subtlest">{busy ? fmt("zaicode.settings.updates.askingGithub") : fmt("zaicode.settings.updates.notCheckedYet")}</p>
          ) : (
            state!.components.map((entry) => (
              <Row key={entry.id} entry={entry} auto={state!.auto[entry.id]} busy={busyIds.has(entry.id)} managed={state!.managed} />
            ))
          )}
        </div>
      )}

      {/* Discoverable Repair ZAICODE & Sanitized Diagnostics controls (§4 / §12) */}
      <div className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3" data-zaicode-repair-panel>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-sm font-medium text-foreground">{fmt("zaicode.settings.updates.health.title")}</span>
          <span className="text-ui-xs text-foreground-subtle">
            {fmt("zaicode.settings.updates.health.description")}
          </span>
          <span className="ml-auto flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={doctorBusy || !state?.installRoot} onClick={() => void runZaicodeDoctor(true)} data-zaicode-repair-button>
              {fmt(doctorBusy ? "zaicode.settings.updates.health.repairing" : "zaicode.settings.updates.health.repair")}
            </Button>
            <Button size="sm" variant="outline" disabled={diagBusy || !state?.installRoot} onClick={() => void exportZaicodeDiagnostics()} data-zaicode-diagnostics-button>
              {fmt(diagBusy ? "zaicode.settings.updates.health.exporting" : "zaicode.settings.updates.health.export")}
            </Button>
          </span>
        </div>
        {doctorReport ? (
          <div className="border border-border/60 p-2 text-ui-xs" role="status" data-zaicode-doctor-report>
            <p className={doctorReport.ok ? "text-[var(--color-success)]" : "text-[var(--color-destructive)]"}>{doctorReport.summary}</p>
            {doctorReport.checks.filter((c) => c.status !== "OK").length > 0 ? (
              <ul className="mt-1 list-disc pl-4 text-foreground-subtle">
                {doctorReport.checks
                  .filter((c) => c.status !== "OK")
                  .map((c) => (
                    <li key={c.id}>
                      <strong>{c.title}</strong> ({c.status}): {c.error ?? c.problem ?? fmt("zaicode.settings.updates.health.checked")}
                    </li>
                  ))}
              </ul>
            ) : null}
            {doctorReport.rawOutput ? (
              <div className="mt-1">
                <button
                  type="button"
                  className="underline text-foreground-subtlest hover:text-foreground"
                  onClick={() => setShowDetails((prev) => !prev)}
                >
                  {fmt(showDetails ? "zaicode.settings.updates.health.hideDetails" : "zaicode.settings.updates.health.showDetails")}
                </button>
                {showDetails ? (
                  <pre className="mt-1 max-h-40 overflow-auto border border-border/40 bg-background p-1.5 font-mono text-ui-sm text-foreground-subtle">
                    {doctorReport.rawOutput}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {diagResult ? (
          <p className={cn("text-ui-xs", diagResult.ok ? "text-[var(--color-success)]" : "text-[var(--color-destructive)]")} role="status">
            {diagResult.ok ? fmt("zaicode.settings.updates.health.saved", { path: diagResult.path ?? "" }) : fmt("zaicode.settings.updates.health.exportFailed", { error: diagResult.error ?? "" })}
          </p>
        ) : null}
      </div>
    </section>
  );
}
