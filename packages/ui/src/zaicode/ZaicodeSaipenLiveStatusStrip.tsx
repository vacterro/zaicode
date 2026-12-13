import { useCallback, type ReactNode } from "react";
import { ChevronDown, ChevronRight, EyeOff, Info, UserCheck } from "lucide-react";
import { useZaicodeSaipen } from "./zaicodeSaipen.js";
import { useZaicodeSaipenOn } from "./zaicodeSaipenSwitch.js";
import { useZaicodeProjectRuntime } from "./zaicodeProjectRuntime.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { useZaicodeComposerPrefs } from "./zaicodeComposerPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { openZaicodeSaipenView } from "./zaicodeActions.js";
import { ZaicodeSaipenStatusShell } from "./ZaicodeSaipenStatusSettings.js";
import {
  ZaicodeSaipenStatusExpanded,
  zaicodeStatusVariantClasses,
} from "./ZaicodeSaipenStatusExpanded.js";
import {
  extractZaicodeSaipenRefusal,
  extractZaicodeSaipenResult,
  formatFreshness,
  isZaicodeNeedUser,
  resolveZaicodeLiveStatus,
} from "./zaicodeSaipenStatusModel.js";

export {
  extractZaicodeSaipenRefusal,
  extractZaicodeSaipenResult,
  formatFreshness,
  isZaicodeNeedUser,
  resolveZaicodeLiveStatus,
} from "./zaicodeSaipenStatusModel.js";

export interface ZaicodeSaipenLiveStatusStripProps {
  workspacePath?: string;
  workspaceIdentity?: string;
  inSubagentDrilldown?: boolean;
  sessionId?: string | null;
}

export function ZaicodeSaipenLiveStatusStrip({
  workspacePath,
  workspaceIdentity,
  inSubagentDrilldown,
  sessionId,
}: ZaicodeSaipenLiveStatusStripProps): ReactNode {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeUiPrefs();
  const showOffer = useZaicodeComposerPrefs((state) => state.showSaipenOffer);
  const snapshot = useZaicodeSaipen(workspacePath ?? "", workspaceIdentity, sessionId);
  const saipenOn = useZaicodeSaipenOn(workspacePath ?? "", workspaceIdentity, sessionId);
  const runtime = useZaicodeProjectRuntime(workspacePath ?? "", workspaceIdentity, snapshot);

  const toggleView = useCallback(() => {
    const current = prefs.saipenStatusView;
    const next =
      current === "collapsed" ? "compact" : current === "compact" ? "expanded" : "collapsed";
    prefs.update({ saipenStatusView: next });
  }, [prefs]);

  const setView = useCallback(
    (view: "compact" | "expanded" | "collapsed") => {
      prefs.update({ saipenStatusView: view });
    },
    [prefs],
  );

  const viewMode = prefs.saipenStatusView ?? "compact";
  const stripStyle = {
    fontSize: `${prefs.saipenStatusFontSize}px`,
    paddingRight: "calc(var(--zaicode-status-lane, 0px) + 0.75rem)",
  };

  const hideView = useCallback(() => {
    prefs.update({ saipenStatusView: "off" });
  }, [prefs]);

  // If nested subagent drilldown or no workspacePath, do not render unrelated status
  if (!workspacePath || inSubagentDrilldown) {
    return null;
  }

  // Off: nothing renders. Turn it back on in Settings -> Layout & home. T-815: SAIPEN itself off is the same.
  if (viewMode === "off" || !saipenOn) {
    return null;
  }

  // If project has no .saipen/ at all and no read error, do not fabricate protocol data
  if (!snapshot) {
    // T-802: with the offer moved into the ⋯ menu, a project without SAIPEN says nothing here.
    if (!showOffer) return null;
    return (
      <ZaicodeSaipenStatusShell>
        <div
          data-testid="zaicode-saipen-live-status-strip"
          data-zaicode-status-strip="true"
          data-saipen-status="uninitialized"
          className="w-full flex shrink-0 items-center justify-between border-b border-border bg-background px-3 py-1 text-[1em] text-foreground-subtle"
          style={stripStyle}
        >
          <span className="flex items-center gap-1.5">
            <Info className="size-3 text-foreground-subtlest" />
            <span>{fmt("zaicode.saipenStatus.uninitialized")}</span>
          </span>
        </div>
      </ZaicodeSaipenStatusShell>
    );
  }

  const needUser = isZaicodeNeedUser(snapshot);
  const result = extractZaicodeSaipenResult(snapshot, fmt);
  const refusal = extractZaicodeSaipenRefusal(snapshot);
  const { status, variant } = resolveZaicodeLiveStatus(snapshot, runtime?.verdict ?? null, fmt);

  const nextAction = snapshot.projection?.nextAction ?? snapshot.nextAction ?? fmt("zaicode.saipenStatus.noneWord");
  const activeTicket = snapshot.doing?.id ?? snapshot.projection?.claimedTicket;
  const activeTicketTitle = snapshot.doing?.title;

  // Collapsed Mode: minimal slim bar
  if (viewMode === "collapsed") {
    return (
      <ZaicodeSaipenStatusShell>
        <div
          data-testid="zaicode-saipen-live-status-strip"
          data-zaicode-status-strip="true"
          data-status-view="collapsed"
          className="w-full flex h-6 shrink-0 items-center justify-between border-b border-border bg-background/80 px-2 text-[1em] select-none"
          style={stripStyle}
        >
          <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
            <button
              type="button"
              onClick={toggleView}
              aria-expanded={false}
              title={fmt("zaicode.saipenStatus.expandTitle")}
              className="flex items-center gap-1 px-1 text-foreground-subtlest hover:text-foreground"
            >
              <ChevronRight className="size-3" />
              <span className="font-mono text-[0.9em] tracking-wider uppercase text-foreground-subtle">
                SAIPEN
              </span>
            </button>
            <span
              className={`rounded-xs border px-1 py-0.5 text-[0.9em] uppercase font-mono ${zaicodeStatusVariantClasses(variant)}`}
              title={fmt("zaicode.saipenStatus.statusTitle", { status })}
            >
              {status}
            </span>
            {needUser ? (
              <span
                className="flex items-center gap-1 rounded-xs border border-orange-500/50 bg-orange-500/20 px-1 py-0.5 font-bold text-[0.9em] text-orange-400"
                title={fmt("zaicode.saipenStatus.humanActionTitle")}
              >
                <UserCheck className="size-2.5" />
                <span>{fmt("zaicode.saipenStatus.needUser")}</span>
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setView("compact")}
              className="px-1.5 text-[0.9em] text-foreground-subtlest hover:text-foreground"
              title={fmt("zaicode.saipenStatus.restoreTitle")}
            >
              {fmt("zaicode.saipenStatus.showWord")}
            </button>
            <button
              type="button"
              onClick={hideView}
              className="p-0.5 text-foreground-subtlest hover:text-foreground"
              title={fmt("zaicode.saipenStatus.hideTitle")}
              aria-label={fmt("zaicode.saipenStatus.hideLabel")}
            >
              <EyeOff className="size-3" />
            </button>
          </div>
        </div>
      </ZaicodeSaipenStatusShell>
    );
  }

  // Expanded Mode: detailed panel
  if (viewMode === "expanded") {
    return (
      <ZaicodeSaipenStatusShell>
        <ZaicodeSaipenStatusExpanded
          snapshot={snapshot}
          verdict={runtime?.verdict ?? null}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          stripStyle={stripStyle}
          onToggle={toggleView}
          onCompact={() => setView("compact")}
          onHide={hideView}
        />
      </ZaicodeSaipenStatusShell>
    );
  }

  // Compact Mode: single horizontal row (~28-34px)
  return (
    <ZaicodeSaipenStatusShell>
      <div
        data-testid="zaicode-saipen-live-status-strip"
        data-zaicode-status-strip="true"
        data-status-view="compact"
        role="region"
        aria-label={fmt("zaicode.saipenStatus.regionLabel")}
        className="w-full @container/status-strip flex min-h-7 shrink-0 items-center justify-between gap-x-2 border-b border-border bg-background px-3 py-1 text-[1em]"
        style={stripStyle}
      >
        <div className="flex min-w-0 flex-1 items-center gap-x-2 overflow-hidden">
          {/* Collapse toggle button */}
          <button
            type="button"
            onClick={toggleView}
            aria-expanded={false}
            title={fmt("zaicode.saipenStatus.expandDetailsTitle")}
            className="flex shrink-0 items-center p-0.5 text-foreground-subtlest hover:text-foreground"
          >
            <ChevronRight className="size-3" />
          </button>

          {/* P0: STATUS */}
          <span
            className={`shrink-0 rounded-xs border px-1.5 py-0.5 text-[0.9em] uppercase font-mono ${zaicodeStatusVariantClasses(variant)}`}
            title={fmt("zaicode.saipenStatus.statusTitle", { status })}
          >
            {status}
          </span>

          {/* P0: NEED USER badge when authoritative human intervention is required */}
          {needUser ? (
            <span
              className="flex shrink-0 items-center gap-1 rounded-xs border border-orange-500/60 bg-orange-500/20 px-1.5 py-0.5 font-bold text-[0.9em] text-orange-400"
              title={fmt("zaicode.saipenStatus.operatorActionTitle")}
            >
              <UserCheck className="size-2.5" />
              <span>{fmt("zaicode.saipenStatus.needUser")}</span>
            </span>
          ) : null}

          {/* P1: NEXT EXACT ACTION preview */}
          <div
            className="min-w-0 max-w-[40%] shrink truncate font-mono text-[1em] text-foreground-subtle"
            title={fmt("zaicode.saipenStatus.nextActionTitle", { action: nextAction })}
          >
            <span className="text-foreground-subtlest mr-1 text-[0.9em] uppercase">{fmt("zaicode.saipenStatus.nextShort")}</span>
            <span className="text-foreground select-all">{nextAction}</span>
          </div>

          {/* P1: RESULT (structured authoritative result or 'Not reported') */}
          <div
            className="hidden @[480px]/status-strip:flex min-w-0 max-w-[25%] shrink truncate text-[1em]"
            title={fmt("zaicode.saipenStatus.resultTitle", { result })}
          >
            <span className="text-foreground-subtlest mr-1 text-[0.9em] uppercase">{fmt("zaicode.saipenStatus.resShort")}</span>
            <span
              className={
                result === fmt("zaicode.saipenStatus.notReported")
                  ? "text-foreground-subtlest italic truncate"
                  : "text-foreground truncate"
              }
            >
              {result}
            </span>
          </div>

          {/* P2: Phase & Ticket */}
          {activeTicket ? (
            <span
              className="hidden @[640px]/status-strip:inline-block shrink-0 rounded-xs border border-border px-1 py-0.2 font-mono text-[0.9em] text-foreground-subtle truncate max-w-[120px]"
              title={activeTicketTitle ? fmt("zaicode.saipenStatus.activeTicketTitleNamed", { id: activeTicket, title: activeTicketTitle }) : fmt("zaicode.saipenStatus.activeTicketTitle", { id: activeTicket })}
            >
              {activeTicket}
            </span>
          ) : null}

          {/* Refusal indicator if present */}
          {refusal ? (
            <span
              className="shrink-0 rounded-xs border border-destructive/50 bg-destructive/15 px-1 py-0.2 font-mono text-[0.9em] font-bold text-destructive truncate max-w-[160px]"
              title={fmt("zaicode.saipenStatus.refusalTitle", { refusal })}
            >
              {fmt("zaicode.saipenStatus.refusalWord")}
            </span>
          ) : null}

          {/* P3: Wide viewport details */}
          <span className="hidden @[900px]/status-strip:inline-flex shrink-0 items-center gap-1 text-[0.9em] text-foreground-subtlest font-mono">
            {snapshot.owner ? <span>{snapshot.owner}</span> : null}
            {snapshot.lastActionTime || snapshot.projection?.readAt ? (
              <span>
                · {formatFreshness(snapshot.projection?.readAt ?? snapshot.lastActionTime, fmt)}
              </span>
            ) : null}
          </span>
        </div>

        {/* Right actions: Details, Expand, Hide */}
        <div className="flex shrink-0 items-center gap-1.5 pl-1">
          <button
            type="button"
            onClick={() => openZaicodeSaipenView(workspacePath, workspaceIdentity)}
            className="hidden @[380px]/status-strip:flex items-center gap-1 px-1.5 text-[0.9em] text-foreground-subtle hover:text-foreground"
            title={fmt("zaicode.saipenStatus.inspectorTitle")}
          >
            <span>{fmt("zaicode.saipenStatus.detailsWord")}</span>
          </button>
          <button
            type="button"
            onClick={() => setView("expanded")}
            aria-label={fmt("zaicode.saipenStatus.expandTitle")}
            title={fmt("zaicode.saipenStatus.expandDetailsShortTitle")}
            className="p-0.5 text-foreground-subtlest hover:text-foreground"
          >
            <ChevronDown className="size-3" />
          </button>
          <button
            type="button"
            onClick={hideView}
            className="hidden @[380px]/status-strip:flex p-0.5 text-foreground-subtlest hover:text-foreground"
            title={fmt("zaicode.saipenStatus.hideTitle")}
            aria-label={fmt("zaicode.saipenStatus.hideLabel")}
          >
            <EyeOff className="size-3" />
          </button>
        </div>
      </div>
    </ZaicodeSaipenStatusShell>
  );
}
