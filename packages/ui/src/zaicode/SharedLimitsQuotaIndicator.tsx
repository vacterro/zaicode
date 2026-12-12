import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { useState } from "react";
import { cn } from "@/components/lib/utils.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import { useZaicodeSidebarPrefs } from "./zaicodeSidebarPrefs.js";
import {
  formatSharedLimitCompactLine,
  formatSharedLimitFreshness,
  formatSharedLimitWindowsLine,
  sharedLimitBadge,
  sharedLimitDetailRows,
  sharedLimitStatusWord,
  useZaicodeSharedLimits,
  useZaicodeSharedLimitsBridge,
  visibleSharedLimitAccounts,
  zaicodeSharedLimitsAvailable,
} from "./sharedLimits.js";
import { useZaicodeClock } from "./ZaicodeLimitViews.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Hide the quota block without a trip through Settings.
 *
 * The durable preference is the Same one the Sidebar settings page toggles
 * (`showSubscriptionQuotas`); nothing here is renderer-local state, so the
 * block stays hidden across restarts and reappears only when re-enabled.
 */
export function hideSubscriptionQuotas(): void {
  useZaicodeSidebarPrefs.getState().update({ showSubscriptionQuotas: false });
}

/**
 * T-371: CommandCode and OpenCode Go as measured by LIMISAW, beside the
 * engine tiles. One source of truth: this component reads the snapshot and
 * never polls a vendor. A missing document draws nothing at all, so the
 * sidebar looks exactly as it did before LIMISAW existed.
 */
export function SharedLimitsQuotaIndicator() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  useZaicodeSharedLimitsBridge();
  const now = useZaicodeClock(30_000) / 1000;
  const result = useZaicodeSharedLimits((state) => state.result);
  const loading = useZaicodeSharedLimits((state) => state.loading);
  const error = useZaicodeSharedLimits((state) => state.error);
  const load = useZaicodeSharedLimits((state) => state.load);
  const [expanded, setExpanded] = useState<string | null>(null);

  if (!zaicodeSharedLimitsAvailable()) return null;
  if (!result || result.state !== "ok" || error) return null;
  const accounts = visibleSharedLimitAccounts(result);
  if (accounts.length === 0) return null;
  const freshness = formatSharedLimitFreshness(result.checkedAtEpoch, now, fmt);

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="mx-1 mt-1 flex flex-col gap-0.5 rounded-md border border-border/60 bg-surface/60 px-1.5 py-1">
      <div className="flex items-center justify-between px-1 text-[10px] uppercase tracking-wide text-foreground-subtle">
        <span title={fmt("zaicode.sharedLimits.indicator.titleHint")}>{fmt("zaicode.sharedLimits.indicator.title")}</span>
        <button
          type="button"
          aria-label={fmt("zaicode.sharedLimits.indicator.reload")}
          title={freshness}
          onClick={() => void load()}
          className="rounded p-0.5 hover:bg-surface-hover hover:text-foreground"
        >
          <RefreshCw className={cn("size-3", loading && "animate-spin")} />
        </button>
      </div>
      {accounts.map((account) => {
        const open = expanded === account.stableId;
        const status = sharedLimitStatusWord(account, fmt);
        return (
          <div key={`${account.providerId}|${account.stableId}`}>
            <button
              type="button"
              aria-expanded={open}
              title={formatSharedLimitCompactLine(account, fmt)}
              onClick={() => setExpanded(open ? null : account.stableId)}
              className="flex w-full items-start gap-1.5 rounded px-1 py-0.5 text-left hover:bg-surface-hover"
            >
              <span className="mt-0.5 w-5 shrink-0 text-[10px] font-semibold text-foreground-subtle">
                {sharedLimitBadge(account.providerId)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-1">
                  <span className="min-w-0 truncate text-ui-sm text-foreground">
                    {account.name}
                    {account.plan ? ` · ${account.plan}` : ""}
                  </span>
                  {status ? (
                    <span className="ml-auto shrink-0 text-[10px] text-amber-500">{status}</span>
                  ) : null}
                </span>
                <span className="block truncate text-[10px] text-foreground-subtle">
                  {formatSharedLimitWindowsLine(account)}
                </span>
              </span>
              {open ? (
                <ChevronDown className="mt-0.5 size-3 shrink-0 text-foreground-subtle" />
              ) : (
                <ChevronRight className="mt-0.5 size-3 shrink-0 text-foreground-subtle" />
              )}
            </button>
            {open ? (
              <div className="mb-1 ml-7 flex flex-col gap-0.5 border-l border-border/60 pl-2 text-[10px]">
                {sharedLimitDetailRows(account, now, freshness).map((row) => (
                  <div key={`${row.labelId}|${row.label}|${row.value}`} className="flex justify-between gap-2">
                    <span className="shrink-0 text-foreground-subtle">{row.labelId === "zaicode.sharedLimits.detail.window" ? row.label : fmt(row.labelId)}</span>
                    <span className="min-w-0 truncate text-foreground">{row.valueId ? (row.valueValues ? fmt(row.valueId, row.valueValues) : fmt(row.valueId)) : (row.valueText ?? row.value)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-60">
        <ContextMenuItem onSelect={hideSubscriptionQuotas}>{fmt("zaicode.sharedLimits.indicator.hide")}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled>{fmt("zaicode.sharedLimits.indicator.reenable")}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
