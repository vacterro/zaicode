import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SharedLimitsQuotaIndicator } from "./SharedLimitsQuotaIndicator.js";
import { ZaicodeEngineBar } from "./ZaicodeEngineBar.js";
import { ZaicodePrefSegment, ZaicodeRightClickSettings } from "./ZaicodePrefControls.js";
import { useZaicodeDefaultModel } from "./zaicodeDefaultModel.js";
import { useZaicodeEngineBarPrefs, zaicodeEngineBarLabel } from "./zaicodeEngineBarPrefs.js";
import {
  useZaicodeActiveEngine,
  useZaicodeEngines,
  useZaicodeResetRefresh,
} from "./zaicodeEngines.js";
import {
  ZAICODE_PROJECT_TOOLS_VIEWS,
  ZAICODE_SIDEBAR_BLOCK_VIEWS,
  useZaicodeSidebarPrefs,
  type ZaicodeProjectToolsView,
  type ZaicodeSidebarBlockView,
} from "./zaicodeSidebarPrefs.js";

/**
 * T-802: the sidebar's control blocks (automation, engines, the project list's
 * own buttons) as one line each. A block is drawn in full, as a line that
 * opens it, or not at all; what it does in the background runs either way.
 */

export type ZaicodeSidebarBlockKey = "automationView" | "engineView";

/** full / one line / hidden, for the block's right-click panel and for Settings -> Sidebar. */
export function ZaicodeSidebarBlockViewSegment({ block }: { block: ZaicodeSidebarBlockKey }) {
  const { intl } = useZCodeIntl();
  const value = useZaicodeSidebarPrefs((state) => state[block]);
  const update = useZaicodeSidebarPrefs((state) => state.update);
  return (
    <ZaicodePrefSegment<ZaicodeSidebarBlockView>
      label={intl.formatMessage({ id: `zaicode.sidebarBlock.${block}` })}
      value={value}
      options={ZAICODE_SIDEBAR_BLOCK_VIEWS.map((view) => ({
        value: view,
        label: intl.formatMessage({ id: `zaicode.sidebarBlock.view.${view}` }),
        hint: intl.formatMessage({ id: `zaicode.sidebarBlock.view.${view}Hint` }),
      }))}
      onChange={(view) => update({ [block]: view })}
    />
  );
}

/** The project list's buttons: a row, or one View button. */
export function ZaicodeProjectToolsViewSegment() {
  const { intl } = useZCodeIntl();
  const value = useZaicodeSidebarPrefs((state) => state.projectToolsView);
  const update = useZaicodeSidebarPrefs((state) => state.update);
  return (
    <ZaicodePrefSegment<ZaicodeProjectToolsView>
      label={intl.formatMessage({ id: "zaicode.sidebarBlock.projectTools" })}
      value={value}
      options={ZAICODE_PROJECT_TOOLS_VIEWS.map((view) => ({
        value: view,
        label: intl.formatMessage({ id: `zaicode.sidebarBlock.projectTools.${view}` }),
        hint: intl.formatMessage({ id: `zaicode.sidebarBlock.projectTools.${view}Hint` }),
      }))}
      onChange={(projectToolsView) => update({ projectToolsView })}
    />
  );
}

/** Right-click on a block's free space: how much of it to show. The controls inside keep their own right-click. */
export function ZaicodeSidebarBlock({
  block,
  children,
}: {
  block: ZaicodeSidebarBlockKey;
  children: ReactNode;
}) {
  const { intl } = useZCodeIntl();
  return (
    <ZaicodeRightClickSettings
      title={intl.formatMessage({ id: `zaicode.sidebarBlock.${block}` })}
      hint={intl.formatMessage({ id: "zaicode.sidebarBlock.hint" })}
      preferenceKey="sidebarSections"
      yieldToInner
      className="flex w-full min-w-0 flex-col"
      panel={<ZaicodeSidebarBlockViewSegment block={block} />}
    >
      {children}
    </ZaicodeRightClickSettings>
  );
}

/** The line a folded block leaves: its name or state, and an arrow. */
export const ZAICODE_SIDEBAR_SUMMARY_LINE =
  "flex min-h-7 w-full min-w-0 items-center gap-1.5 border border-border px-2 py-0.5 text-ui-xs text-foreground hover:bg-hover";

/** "Engine ▾": what the next chat runs on, and the whole engine block one click away. */
function ZaicodeEngineSummary({ children }: { children: ReactNode }) {
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  const selected = useZaicodeDefaultModel();
  const activeEngine = useZaicodeActiveEngine();
  const account = useZaicodeEngines().accounts.find((entry) => entry.id === activeEngine);
  const current = account?.label ?? (selected ? zaicodeEngineBarLabel(selected.modelId) : "—");
  const title = intl.formatMessage({ id: "zaicode.sidebarBlock.engineSummaryTitle" }, { current });
  return (
    <div className="px-2 py-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={ZAICODE_SIDEBAR_SUMMARY_LINE}
            title={title}
            aria-label={title}
            data-zaicode-engine-summary=""
          >
            <span className="shrink-0 text-foreground-subtle">
              {intl.formatMessage({ id: "zaicode.sidebarBlock.engineWord" })}
            </span>
            <span className="min-w-0 flex-1 truncate text-left">{current}</span>
            <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="bottom" className="w-80 max-w-[90vw] gap-1 p-1">
          {children}
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** The subscription tiles with the quotas under them, as full / one line / hidden; with neither wanted, nothing. */
export function ZaicodeEngineBlock() {
  // T-266: the quota refresh at a window reset belongs to the block, not to the tiles: it runs however little is drawn.
  useZaicodeResetRefresh();
  const view = useZaicodeSidebarPrefs((state) => state.engineView);
  const showQuotas = useZaicodeSidebarPrefs((state) => state.showSubscriptionQuotas);
  const showTiles = useZaicodeEngineBarPrefs((state) => state.showSubs);
  if (view === "hidden" || (!showTiles && !showQuotas)) return null;
  const tiles = (
    <>
      {showTiles ? <ZaicodeEngineBar /> : null}
      {showQuotas ? <SharedLimitsQuotaIndicator /> : null}
    </>
  );
  return (
    <ZaicodeSidebarBlock block="engineView">
      {view === "summary" ? <ZaicodeEngineSummary>{tiles}</ZaicodeEngineSummary> : tiles}
    </ZaicodeSidebarBlock>
  );
}

export interface ZaicodeProjectViewMenuRow {
  key: string;
  label: string;
  control: ReactNode;
}

/** "Projects ▾": the project list's grouping, order and bulk actions, each with its name. */
export function ZaicodeProjectViewMenu({
  open,
  onOpenChange,
  current,
  lead,
  rows,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The view in use: the button's own text. */
  current: string;
  lead: ReactNode;
  rows: readonly ZaicodeProjectViewMenuRow[];
}) {
  const { intl } = useZCodeIntl();
  const title = intl.formatMessage({ id: "zaicode.sidebarBlock.viewMenuTitle" }, { current });
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-7 min-w-0 items-center gap-1 border border-transparent px-1.5 text-ui-sm text-foreground-subtle hover:border-border hover:bg-hover hover:text-foreground aria-expanded:text-foreground"
          title={title}
          aria-label={title}
          data-zaicode-project-view-menu=""
        >
          <span className="truncate">{current}</span>
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        className="w-72 max-w-[90vw] gap-1 p-2 text-ui-xs"
      >
        {lead}
        {rows.map((row) => (
          <div
            key={row.key}
            className="flex min-h-7 items-center justify-between gap-2"
            data-zaicode-view-row={row.key}
          >
            <span className="min-w-0 truncate text-foreground-subtle">{row.label}</span>
            <div className="flex shrink-0 items-center">{row.control}</div>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
