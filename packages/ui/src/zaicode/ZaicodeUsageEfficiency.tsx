import type {
  ZaicodeOptimizationFindingDto,
  ZaicodeOptimizationSummaryDto,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { formatZaicodeUsageCount as number, formatZaicodeUsageCost as cost } from "./zaicodeUsageLabels.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * SRC-206 Milestone 1 — read-only optimization visibility.
 *
 * Presentation only: the summary and the findings arrive already computed by
 * `IZaicodeOptimizationService`, so this panel can be rendered (and asserted)
 * with plain data, and a missing or failing host service cannot break the
 * usage page — `null` simply reads as "not measured yet".
 */
export interface ZaicodeUsageEfficiencyProps {
  summary: ZaicodeOptimizationSummaryDto | null;
  findings: readonly ZaicodeOptimizationFindingDto[];
  loading: boolean;
}

export function ZaicodeUsageEfficiency({ summary, findings, loading }: ZaicodeUsageEfficiencyProps) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    <div
      className="space-y-3 border border-border p-3 text-ui-base"
      role="tabpanel"
      aria-label={fmt("zaicode.usageEfficiency.regionLabel")}
      data-testid="zaicode-optimization-efficiency"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div>
          <strong className="text-ui-sm flex items-center gap-1.5">
            optimAIzr Engine
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground-subtle border border-border">
              v0.10.2 · MIT
            </span>
          </strong>
          <p className="text-foreground-subtle">{fmt("zaicode.usageEfficiency.engineBlurb")}</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded border border-border bg-surface px-2 py-0.5 font-medium text-foreground">
            {fmt("zaicode.usageEfficiency.observeRecommend")}
          </span>
          <span className="text-[10px] text-foreground-subtle">{fmt("zaicode.usageEfficiency.mutationsLocked")}</span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="border border-border p-2">
          <span className="block text-foreground-subtle">{fmt("zaicode.usageEfficiency.cacheHitRate")}</span>
          <strong className="text-ui-sm tabular-nums">
            {summary ? `${(summary.cacheHitRate * 100).toFixed(1)}%` : "—"}
          </strong>
          <span className="block text-[10px] text-foreground-subtle">
            {summary
              ? fmt("zaicode.usageEfficiency.cacheReadWritten", { read: number(summary.cacheReadTokens), written: number(summary.cacheWriteTokens) })
              : fmt("zaicode.usageEfficiency.noCacheEvents")}
          </span>
        </div>
        <div className="border border-border p-2">
          <span className="block text-foreground-subtle">{fmt("zaicode.usageEfficiency.billedSpend")}</span>
          <strong className="text-ui-sm tabular-nums">{summary ? cost(summary.totalCostUsd) : "—"}</strong>
          <span className="block text-[10px] text-foreground-subtle">
            {summary && summary.unpricedCalls > 0
              ? fmt("zaicode.usageEfficiency.callsUnpriced", { count: number(summary.unpricedCalls) })
              : fmt("zaicode.usageEfficiency.directInvoices")}
          </span>
        </div>
        <div className="border border-border p-2">
          <span className="block text-foreground-subtle">{fmt("zaicode.usageEfficiency.subscriptionValue")}</span>
          <strong className="text-ui-sm tabular-nums text-foreground-subtle">
            {summary ? cost(summary.apiEquivalentCostUsd) : "—"}
          </strong>
          <span className="block text-[10px] text-foreground-subtle">{fmt("zaicode.usageEfficiency.apiEquivalentNote")}</span>
        </div>
        <div className="border border-border p-2">
          <span className="block text-foreground-subtle">{fmt("zaicode.usageEfficiency.potentialSavings")}</span>
          <strong className="text-ui-sm tabular-nums text-[var(--color-brand)]">
            {summary ? cost(summary.potentialSavingsMonthlyUsd) : "—"}
          </strong>
          <span className="block text-[10px] text-foreground-subtle">{fmt("zaicode.usageEfficiency.wasteRulesNote")}</span>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <strong>{fmt("zaicode.usageEfficiency.findingsHeading", { count: findings.length })}</strong>
          {loading ? <span className="text-foreground-subtle">{fmt("zaicode.usageEfficiency.analyzing")}</span> : null}
        </div>

        {findings.length > 0 ? (
          <div className="space-y-2">
            {findings.map((finding, idx) => (
              <div
                key={`${finding.rule}:${idx}`}
                className="border border-border p-2.5 bg-surface/30 space-y-1.5"
                data-optimization-finding={finding.rule}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px] uppercase font-semibold",
                        finding.severity === "high"
                          ? "bg-destructive/15 text-destructive border border-destructive/30"
                          : finding.severity === "medium"
                            ? "bg-warning/15 text-warning border border-warning/30"
                            : "bg-surface text-foreground-subtle border border-border",
                      )}
                    >
                      {finding.severity}
                    </span>
                    <span className="rounded bg-muted px-1 py-0.5 text-[10px] border border-border text-foreground-subtle">
                      {finding.evidenceKind}
                    </span>
                    <strong className="text-ui-xs">{finding.title}</strong>
                  </div>
                  <div className="text-[11px] tabular-nums">
                    <span className="text-foreground-subtle">{fmt("zaicode.usageEfficiency.potentialLabel")}</span>
                    <strong className="text-[var(--color-brand)]">
                      {cost(finding.savingsMonthlyUsd)}{fmt("zaicode.usageEfficiency.perMonthSuffix")}
                    </strong>
                    <span className="text-foreground-subtle ml-1">{fmt("zaicode.usageEfficiency.confidenceSuffix", { confidence: finding.confidence })}</span>
                  </div>
                </div>

                <p className="text-foreground-subtle">{finding.detail}</p>
                <p className="text-[11px] text-foreground-subtle italic">{finding.why}</p>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border/50 text-[11px]">
                  <span className="text-foreground-subtle">
                    {fmt("zaicode.usageEfficiency.affectedLine", {
                      calls: finding.affectedCalls,
                      models: finding.affectedModels.join(", ") || fmt("zaicode.usageEfficiency.allModels"),
                    })}
                  </span>
                  <div className="flex items-center gap-1">
                    <span className="text-foreground-subtle">{fmt("zaicode.usageEfficiency.recommendedLabel")}</span>
                    <span className="font-medium text-foreground">{finding.fix}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="border border-dashed border-border p-6 text-center text-foreground-subtle">
            {loading
              ? fmt("zaicode.usageEfficiency.evaluatingEmpty")
              : fmt("zaicode.usageEfficiency.noWasteEmpty")}
          </div>
        )}
      </div>
    </div>
  );
}
