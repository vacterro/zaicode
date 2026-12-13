/* oxlint-disable eslint(max-lines) */
import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  BrushCleaning,
  CheckCircle2,
  Clock,
  Database,
  HardDrive,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SessionsStorageDirControl } from "@/settings/SessionsStorageDirControl.js";
import { InkwellDirControl } from "@/settings/InkwellDirControl.js";
import { purgeAllSessionsHistory } from "@/zaicode/zaicodeClearAllStorageSweep.js";
import { MAX_STORAGE_RETENTION_MINUTES } from "@zcode/shared";
import type {
  ZCodeStorageCleanupPassResult,
  ZCodeStorageOptimizeResult,
  ZCodeStorageStatusResult,
} from "@zcode/services";
import { uiLocale } from "@/i18n/activeText.js";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(val >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

// T-748 / MODE2-37 §7: retention is opt-in; the default keeps history forever.
const RETENTION_OPTIONS: readonly { value: number; label: string; labelId?: string }[] = [
  { value: 5, label: "5m" },
  { value: 15, label: "15m" },
  { value: 30, label: "30m" },
  { value: 60, label: "1h" },
  { value: 180, label: "3h" },
  { value: 360, label: "6h" },
  { value: 1440, label: "24h" },
  { value: 10080, label: "7d" },
  { value: 43200, label: "30d" },
  { value: 0, label: "Never (Default)", labelId: "zaicode.storageSettingsSection.neverDefault" },
];

export function ZaicodeStorageSettingsSection() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const baseServices = useBaseWorkspaceServices();
  const agentService = baseServices?.zcodeAgentService;

  const [data, setData] = useState<ZCodeStorageStatusResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isCleaning, setIsCleaning] = useState(false);
  const [isOptimizing, setIsOptimizing] = useState(false);
  const [isClearingAll, setIsClearingAll] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    type: "info" | "success" | "error";
    text: string;
  } | null>(null);

  const [customMinutes, setCustomMinutes] = useState("");
  const [isCustomMode, setIsCustomMode] = useState(false);

  const refreshStatus = useCallback(async () => {
    if (!agentService) return;
    setLoading(true);
    setError(null);
    try {
      const result = await agentService.getStorageStatus();
      setData(result);
      if (
        result.config.retentionMinutes > 0 &&
        !RETENTION_OPTIONS.some((opt) => opt.value === result.config.retentionMinutes)
      ) {
        setIsCustomMode(true);
        setCustomMinutes(String(result.config.retentionMinutes));
      }
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [agentService]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const handleToggleAutoCleanup = async (enabled: boolean) => {
    if (!agentService) return;
    try {
      await agentService.updateStorageConfig({ autoCleanupEnabled: enabled });
      toast(
        enabled
          ? intl.formatMessage({
              id: "settings.zaicodeStorage.autoEnabledToast",
              defaultMessage: "Automatic cleanup enabled",
            })
          : intl.formatMessage({
              id: "settings.zaicodeStorage.autoDisabledToast",
              defaultMessage: "Automatic cleanup disabled",
            }),
      );
      await refreshStatus();
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      toast(msg);
    }
  };

  const handleSelectRetention = async (minutes: number) => {
    if (!agentService) return;
    try {
      setIsCustomMode(false);
      await agentService.updateStorageConfig({ retentionMinutes: minutes });
      toast(
        intl.formatMessage(
          {
            id: "settings.zaicodeStorage.retentionUpdatedToast",
            defaultMessage: "Retention window set to {minutes} minutes",
          },
          { minutes: minutes === 0 ? "Unlimited" : minutes },
        ),
      );
      await refreshStatus();
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      toast(msg);
    }
  };

  const handleApplyCustomRetention = async () => {
    const parsed = Number(customMinutes);
    if (!customMinutes.trim() || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_STORAGE_RETENTION_MINUTES) {
      toast(
        intl.formatMessage({
          id: "settings.zaicodeStorage.invalidCustomTime",
          defaultMessage: "Enter a whole number of minutes from 0 to 5256000 (0 means Never).",
        }),
      );
      return;
    }
    await handleSelectRetention(parsed);
  };

  const handleCleanNow = async () => {
    if (!agentService || isCleaning) return;
    setIsCleaning(true);
    setActionNotice(null);
    try {
      const result: ZCodeStorageCleanupPassResult = await agentService.cleanStorageNow();
      const unknown = intl.formatMessage({ id: "settings.zaicodeStorage.unknown", defaultMessage: "Unknown" });
      // IntlProvider 只替换 {key}，不解析 ICU select；先按状态选取普通消息。
      let text: string;
      if (result.status === "disabled") {
        text = intl.formatMessage({
          id: "settings.zaicodeStorage.cleanupDisabledNotice",
          defaultMessage: "Cleanup disabled by retention policy.",
        });
      } else if (result.status === "skipped_active_work") {
        // T-553: the reason distinguishes a stopped coordinator, a pass already
        // running and a foreign maintenance lease. Without one (older runtime),
        // keep the generic wording instead of guessing.
        text = result.reason === "disposed"
          ? intl.formatMessage({
              id: "settings.zaicodeStorage.cleanupSkippedDisposedNotice",
              defaultMessage: "Cleanup skipped: the background storage coordinator is stopped.",
            })
          : result.reason === "foreign_lease"
            ? intl.formatMessage({
                id: "settings.zaicodeStorage.cleanupSkippedLeaseNotice",
                defaultMessage: "Cleanup skipped: another ZAICODE process holds the storage maintenance lease.",
              })
            : result.reason === "scan_in_progress"
              ? intl.formatMessage({
                  id: "settings.zaicodeStorage.cleanupSkippedBusyNotice",
                  defaultMessage: "Cleanup skipped: a cleanup pass is already running.",
                })
              : intl.formatMessage({
                  id: "settings.zaicodeStorage.cleanupSkippedNotice",
                  defaultMessage: "Cleanup skipped: maintenance or protected work is active.",
                });
      } else if (result.status === "failed") {
        text = intl.formatMessage(
          {
            id: "settings.zaicodeStorage.cleanupFailedNotice",
            defaultMessage: "Cleanup failed after deleting {deleted} sessions: {error}",
          },
          { deleted: result.deletedSessions, error: result.error ?? unknown },
        );
      } else {
        text = intl.formatMessage(
          {
            id: "settings.zaicodeStorage.cleanupCompletedNotice",
            defaultMessage:
              "Cleanup pass completed in {duration}ms. Deleted: {deleted}. Remaining eligible: {remaining}. Protected: {preserved}. Physical space reclaimed: {reclaimed}.",
          },
          {
            duration: result.durationMs,
            deleted: result.deletedSessions,
            remaining: result.remainingEligibleKnown === true ? String(result.remainingEligible) : unknown,
            preserved: result.preservedActive,
            reclaimed: result.reclaimedBytes === undefined ? unknown : formatBytes(result.reclaimedBytes),
          },
        );
      }
      if (result.cursorPersisted === false) {
        text += intl.formatMessage({
          id: "settings.zaicodeStorage.cursorNotSaved",
          defaultMessage: " Scan cursor was not saved; the next pass may repeat earlier candidates.",
        });
      }
      setActionNotice({
        type: result.status === "failed" ? "error" : result.status === "completed" && result.cursorPersisted !== false ? "success" : "info",
        text,
      });
      toast(text);
      await refreshStatus();
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      setActionNotice({ type: "error", text: msg });
      toast(msg);
    } finally {
      setIsCleaning(false);
    }
  };

  const handleOptimize = async () => {
    if (!agentService || isOptimizing) return;
    setIsOptimizing(true);
    setActionNotice(null);
    try {
      const result: ZCodeStorageOptimizeResult = await agentService.optimizeStorage();
      const confirmed = result.vacuumed && result.walBusy === 0;
      let text: string;
      if (result.walBusy > 0) {
        text = intl.formatMessage({
          id: "settings.zaicodeStorage.optimizeBusyNotice",
          defaultMessage:
            "Optimization deferred: WAL checkpoint is busy. Physical reclamation is not confirmed.",
        });
      } else if (!result.vacuumed) {
        text = intl.formatMessage(
          {
            id: "settings.zaicodeStorage.optimizeDeferredNotice",
            defaultMessage: "VACUUM was not performed ({reason}). No physical reclamation confirmed.",
          },
          { reason: result.reason ?? "maintenance deferred" },
        );
      } else if (result.reclaimedBytes === 0) {
        text = intl.formatMessage({
          id: "settings.zaicodeStorage.optimizeUnchangedNotice",
          defaultMessage: "Database optimized. No physical disk space reclaimed.",
        });
      } else {
        text = intl.formatMessage(
          {
            id: "settings.zaicodeStorage.optimizeCompletedNotice",
            defaultMessage:
              "Database optimized: {before} to {after}. Measured physical space reclaimed: {freed}.",
          },
          {
            before: formatBytes(result.beforeBytes),
            after: formatBytes(result.afterBytes),
            freed: formatBytes(result.reclaimedBytes),
          },
        );
      }
      setActionNotice({ type: confirmed ? "success" : "info", text });
      toast(text);
      await refreshStatus();
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      setActionNotice({ type: "error", text: msg });
      toast(msg);
    } finally {
      setIsOptimizing(false);
    }
  };

  const handleClearAllHistory = async () => {
    if (!agentService || isClearingAll) return;
    const totalSessions = data?.storage.totalSessions ?? 0;
    setIsClearingAll(true);
    setActionNotice(null);
    try {
      const result = await purgeAllSessionsHistory(agentService);
      const unknown = intl.formatMessage({ id: "settings.zaicodeStorage.unknown", defaultMessage: "Unknown" });
      const text = intl.formatMessage(
        {
          id: "settings.zaicodeStorage.clearAllDoneNotice",
          defaultMessage:
            "CLEAR ALL finished: deleted {deleted} session(s), preserved {preserved} protected session(s), reclaimed {reclaimed} of physical disk space.",
        },
        {
          deleted: result.deletedSessions,
          preserved: result.preservedSessions,
          reclaimed: result.vacuumed ? formatBytes(result.reclaimedBytes) : unknown,
        },
      );
      setActionNotice({
        type: result.problems.length > 0 ? "info" : "success",
        text: [text, ...result.problems].join(" "),
      });
      toast(text);
      await refreshStatus();
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      setActionNotice({ type: "error", text: msg });
      toast(msg);
    } finally {
      setIsClearingAll(false);
    }
  };

  if (!agentService) {
    return (
      <div className="border border-border bg-card p-4 text-ui-xs text-foreground-subtle">
        {intl.formatMessage({
          id: "settings.zaicodeStorage.unavailable",
          defaultMessage: "Storage manager is available in desktop runtime.",
        })}
      </div>
    );
  }

  const storage = data?.storage;
  const config = data?.config;

  return (
    <div className="flex flex-col gap-4 text-ui-xs">
      {/* Header & Quick Action Bar */}
      <section className="flex flex-col gap-2 border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Database className="h-5 w-5 text-foreground" />
            <div>
              <h1 className="text-ui-lg font-semibold text-foreground">
                {intl.formatMessage({
                  id: "settings.zaicodeStorage.title",
                  defaultMessage: "Storage & Retention",
                })}
              </h1>
              <p className="text-foreground-subtle">
                {intl.formatMessage({
                  id: "settings.zaicodeStorage.subtitle",
                  defaultMessage:
                    "Native SQLite storage management, automatic session cleanup, and database compaction.",
                })}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => void refreshStatus()}
              className="gap-1.5"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {intl.formatMessage({
                id: "settings.zaicodeStorage.refresh",
                defaultMessage: "Refresh",
              })}
            </Button>
          </div>
        </div>

        {storage?.dbPath && (
          <div className="mt-2 flex items-center gap-2 rounded border border-border/60 bg-surface/50 px-2.5 py-1.5 font-mono text-ui-xs text-foreground-subtle">
            <HardDrive className="h-3.5 w-3.5 shrink-0 text-foreground-subtle" />
            <span className="truncate" title={storage.dbPath}>
              {storage.dbPath}
            </span>
          </div>
        )}
      </section>

      <SessionsStorageDirControl activeDbPath={storage?.dbPath} />
      <InkwellDirControl />

      {/* Action Notification Banner */}
      {actionNotice && (
        <div
          role={actionNotice.type === "error" ? "alert" : "status"}
          className={cn(
            "flex items-center gap-2 border border-border bg-card p-3 text-ui-xs",
            actionNotice.type === "error" ? "text-destructive" : "text-foreground",
          )}
        >
          {actionNotice.type === "success" ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          ) : (
            <AlertTriangle className="h-4 w-4 shrink-0" />
          )}
          <span>{actionNotice.text}</span>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center gap-2 border border-border bg-card p-3 text-ui-xs text-destructive">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Metric Cards Grid */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {/* Card 1: Database Size */}
        <div className="flex flex-col gap-1 border border-border bg-card p-3">
          <span className="text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.cardDbSize",
              defaultMessage: "Database Size",
            })}
          </span>
          <span className="font-mono text-ui-xl font-semibold text-foreground">
            {storage ? formatBytes(storage.dbSizeBytes) : "—"}
          </span>
          <span className="text-ui-xs text-foreground-subtle">
            {fmt("zaicode.storageSettingsSection.walShmTotal", { wal: storage ? formatBytes(storage.walSizeBytes) : "—", shm: storage ? formatBytes(storage.shmSizeBytes) : "—", total: storage ? formatBytes(storage.totalSizeBytes) : "—" })}
          </span>
        </div>

        {/* Card 2: Reclaimable Free Space */}
        <div className="flex flex-col gap-1 border border-border bg-card p-3">
          <span className="text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.cardReclaimable",
              defaultMessage: "Reclaimable Space",
            })}
          </span>
          <span className="font-mono text-ui-xl font-semibold text-emerald-400">
            {storage ? formatBytes(storage.reclaimableBytes) : "—"}
          </span>
          <span className="text-ui-xs text-foreground-subtle">
            {fmt("zaicode.storageSettingsSection.freelistPages", { pages: storage ? storage.freelistCount.toLocaleString(uiLocale()) : "—", size: storage ? formatBytes(storage.freelistCount * storage.pageSize) : "—" })}
          </span>
        </div>

        {/* Card 3: Total Sessions */}
        <div className="flex flex-col gap-1 border border-border bg-card p-3">
          <span className="text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.cardSessions",
              defaultMessage: "Total Sessions",
            })}
          </span>
          <span className="font-mono text-ui-xl font-semibold text-foreground">
            {storage ? storage.totalSessions.toLocaleString(uiLocale()) : "—"}
          </span>
          <span className="text-ui-xs text-foreground-subtle">
            {fmt("zaicode.storageSettingsSection.indexedSqliteSessionRecords")}
          </span>
        </div>

        {/* Card 4: Cleanup Eligibility */}
        <div className="flex flex-col gap-1 border border-border bg-card p-3">
          <span className="text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.cardEligibility",
              defaultMessage: "Cleanup Candidates",
            })}
          </span>
          <span className="font-mono text-ui-xl font-semibold text-amber-400">
            {storage?.eligibleSessionsKnown === true
              ? storage.eligibleSessions.toLocaleString(uiLocale())
              : intl.formatMessage({ id: "settings.zaicodeStorage.unknown", defaultMessage: "Unknown" })}
          </span>
          <span className="text-ui-xs text-foreground-subtle">
            {fmt("zaicode.storageSettingsSection.protectedActive", { count: storage?.eligibleSessionsKnown === true
              ? storage.activeOrProtectedSessions.toLocaleString(uiLocale())
              : intl.formatMessage({ id: "settings.zaicodeStorage.unknown", defaultMessage: "Unknown" }) })}
          </span>
        </div>
      </div>

      {/* Automated Retention Policy */}
      <section className="flex flex-col gap-4 border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div>
            <h2 className="text-ui-base font-semibold text-foreground">
              {intl.formatMessage({
                id: "settings.zaicodeStorage.autoCleanupTitle",
                defaultMessage: "Automated History Cleanup",
              })}
            </h2>
            <p className="mt-0.5 text-foreground-subtle">
              {intl.formatMessage({
                id: "settings.zaicodeStorage.autoCleanupHint",
                defaultMessage:
                  "Periodically removes eligible history older than the retention window. Never disables retention cleanup, including Clean Now.",
              })}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <span className="font-medium text-foreground">
              {config?.autoCleanupEnabled
                ? intl.formatMessage({
                    id: "settings.zaicodeStorage.enabled",
                    defaultMessage: "Enabled",
                  })
                : intl.formatMessage({
                    id: "settings.zaicodeStorage.disabled",
                    defaultMessage: "Disabled",
                  })}
            </span>
            <Switch
              checked={config?.autoCleanupEnabled ?? false}
              disabled={!config || loading}
              onCheckedChange={(checked) => void handleToggleAutoCleanup(checked)}
            />
          </div>
        </div>

        {/* Retention Duration Window */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-foreground-subtle" />
            <span className="font-medium text-foreground">
              {intl.formatMessage({
                id: "settings.zaicodeStorage.retentionWindow",
                defaultMessage: "Retention Window",
              })}
            </span>
            <span className="text-foreground-subtle">
              {fmt("zaicode.storageSettingsSection.current", { minutes: config?.retentionMinutes === 0 ? fmt("zaicode.storageSettingsSection.unlimited") : fmt("zaicode.storageSettingsSection.minutes", { minutes: config?.retentionMinutes ?? "—" }) })}
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5 pt-1">
            {RETENTION_OPTIONS.map((option) => {
              const isSelected = !isCustomMode && config?.retentionMinutes === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  className={cn(
                    "border px-2.5 py-1 text-ui-xs transition-colors",
                    isSelected
                      ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected font-semibold text-foreground"
                      : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
                  )}
                  onClick={() => void handleSelectRetention(option.value)}
                >
                  {option.labelId ? fmt(option.labelId) : option.label}
                </button>
              );
            })}
            <button
              type="button"
              className={cn(
                "border px-2.5 py-1 text-ui-xs transition-colors",
                isCustomMode
                  ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected font-semibold text-foreground"
                  : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
              )}
              onClick={() => setIsCustomMode(true)}
            >
              {intl.formatMessage({
                id: "settings.zaicodeStorage.customBtn",
                defaultMessage: "Custom…",
              })}
            </button>
          </div>

          {isCustomMode && (
            <div className="mt-2 flex items-center gap-2 rounded border border-border bg-surface p-2.5">
              <span className="text-foreground-subtle">
                {intl.formatMessage({
                  id: "settings.zaicodeStorage.customMinutesPrompt",
                  defaultMessage: "Custom retention (minutes):",
                })}
              </span>
              <input
                type="number"
                min="0"
                step="1"
                value={customMinutes}
                onChange={(e) => setCustomMinutes(e.target.value)}
                placeholder="e.g. 45"
                className="w-24 border border-border bg-background px-2 py-1 text-ui-xs text-foreground focus:outline-none focus:ring-1 focus:ring-border-hover"
              />
              <Button size="sm" variant="default" onClick={() => void handleApplyCustomRetention()}>
                {intl.formatMessage({
                  id: "settings.zaicodeStorage.apply",
                  defaultMessage: "Apply",
                })}
              </Button>
            </div>
          )}
        </div>
      </section>

      {/* Safety Protections Banner */}
      <section className="flex items-start gap-3 border border-border bg-card p-4 text-ui-xs">
        <ShieldCheck className="h-5 w-5 shrink-0 text-foreground" />
        <div className="flex flex-col gap-1">
          <h3 className="font-semibold text-foreground">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.safetyTitle",
              defaultMessage: "Protected Work",
            })}
          </h3>
          <p className="text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.safetyDesc",
              defaultMessage:
                "Cleanup preserves pinned sessions and work with active, queued, paused or recoverable state. If protection cannot be verified, deletion is refused.",
            })}
          </p>
        </div>
      </section>

      {/* Manual Actions & Maintenance */}
      <section className="flex flex-col gap-3 border border-border bg-card p-4">
        <div>
          <h2 className="text-ui-base font-semibold text-foreground">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.maintenanceTitle",
              defaultMessage: "Database Maintenance",
            })}
          </h2>
          <p className="mt-0.5 text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.maintenanceHint",
              defaultMessage:
                "Cleanup removes eligible history. Database optimization may reclaim physical space; active work, a busy WAL or a large database can defer it.",
            })}
          </p>
          <p className="mt-1 text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.zaicodeStorage.clearAllHint",
              defaultMessage:
                "Clear All Sessions ignores the retention window and deletes every idle session with its whole message history, then compacts the database. Projects, the workspace list, settings and project files are kept.",
            })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-2">
          {/* Clean Now Button */}
          <Button
            size="sm"
            variant="outline"
            disabled={isCleaning || isOptimizing || isClearingAll}
            onClick={() => void handleCleanNow()}
            className="gap-2"
          >
            <Trash2 className="h-4 w-4 text-foreground" />
            {isCleaning
              ? intl.formatMessage({
                  id: "settings.zaicodeStorage.cleaning",
                  defaultMessage: "Cleaning…",
                })
              : intl.formatMessage({
                  id: "settings.zaicodeStorage.cleanNow",
                  defaultMessage: "Clean Now",
                })}
          </Button>

          {/* Optimize Database Button */}
          <Button
            size="sm"
            variant="outline"
            disabled={isCleaning || isOptimizing || isClearingAll}
            onClick={() => void handleOptimize()}
            className="gap-2"
          >
            <Sparkles className="h-4 w-4 text-foreground" />
            {isOptimizing
              ? intl.formatMessage({
                  id: "settings.zaicodeStorage.optimizing",
                  defaultMessage: "Optimizing (VACUUM)…",
                })
              : intl.formatMessage({
                  id: "settings.zaicodeStorage.optimizeDatabase",
                  defaultMessage: "Optimize Database",
                })}
          </Button>

          {/* CLEAR ALL Button: irreversible purge of every session and history */}
          <Button
            size="sm"
            variant="destructive"
            disabled={loading || isCleaning || isOptimizing || isClearingAll}
            onClick={() => void handleClearAllHistory()}
            className="gap-2"
            data-zaicode-clear-all-history={storage?.totalSessions ?? 0}
            title={intl.formatMessage({
              id: "settings.zaicodeStorage.clearAllButtonTitle",
              defaultMessage:
                "Irreversibly delete every session and its whole message history, then compact the database. Projects are kept.",
            })}
          >
            <BrushCleaning className="h-4 w-4" />
            {isClearingAll
              ? intl.formatMessage({
                  id: "settings.zaicodeStorage.clearAllRunning",
                  defaultMessage: "Clearing everything…",
                })
              : intl.formatMessage({
                  id: "settings.zaicodeStorage.clearAllButton",
                  defaultMessage: "Clear All Sessions",
                })}
          </Button>
        </div>
      </section>
    </div>
  );
}
