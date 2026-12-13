import type { ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";
import { ZaicodeComposerWorkingFor } from "@/zaicode/ZaicodeComposerWorkingFor.js";
import {
  ZaicodeComposerCompactToggle,
  ZaicodeSaipenModesRow,
  type ZaicodeStripMode,
} from "./ZaicodeSaipenCompact.js";
import { splitZaicodeMenuHeading } from "./zaicodeComposerMoreMenuModel.js";
import { ZaicodeComposerMenuEntries } from "./zaicodeComposerMenuEntries.js";

/** One label on the left, its control on the right: every control in the menu says what it is. */
function MenuRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-2 px-2" data-zaicode-more-row>
      <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">{label}</span>
      <div className="flex shrink-0 items-center">{children}</div>
    </div>
  );
}

/**
 * T-812: the body of the strip's ⋯ More menu. The old body was one wrapped
 * flow of mixed controls: icon-only toggles with no name, a long two-line
 * heading, the modes repeating their own "MODES:" label, buttons of every
 * width. Here each section has one heading, STEP / CLEAR and the modes are
 * equal-width cells, and every toggle has its name beside it. The controls
 * are the same components with the same handlers and test ids.
 */
export function ZaicodeComposerMoreMenuBody({
  lead,
  hasSaipen,
  disabled,
  onStep,
  nightHunt,
  clearButton,
  autoGoal,
  autoRetry,
  sessionId,
  selfWorking,
  endActions,
  modes,
  parallelHint,
  mainWorking,
  shiftPressed,
  onMode,
  onOpenState,
}: {
  /** What the menu offers first: SAIPEN for a project that has none. */
  lead?: ReactNode;
  hasSaipen: boolean;
  disabled: boolean;
  onStep: () => void;
  /** T-828: always here, whether or not its button stands in the message box. */
  nightHunt: ReactNode;
  clearButton: ReactNode;
  /** The Auto-Goal and Auto retry switches, keyed to the project by the strip. */
  autoGoal: ReactNode;
  autoRetry: ReactNode;
  sessionId?: string | null;
  selfWorking: boolean;
  endActions?: ReactNode;
  modes: readonly ZaicodeStripMode[];
  parallelHint: boolean;
  mainWorking: boolean;
  shiftPressed?: boolean;
  onMode: (mode: ZaicodeStripMode, shiftKey: boolean) => void;
  onOpenState: () => void;
}) {
  const { intl } = useZCodeIntl();
  const text = (id: string, defaultMessage: string) => intl.formatMessage({ id, defaultMessage });
  // T-812: every section can be switched off (Settings -> Layout & home, or right-click the ⋯ menu's compact button).
  const showSessionWork = useZaicodeComposerPrefs((state) => state.menuSessionWork);
  const showAutoSwitches = useZaicodeComposerPrefs((state) => state.menuAutoSwitches);
  // Modes and the STATE link speak about `.saipen/`; a project without one has neither.
  const showModes = useZaicodeComposerPrefs((state) => state.showModes) && hasSaipen;
  const showStateLink = useZaicodeComposerPrefs((state) => state.menuStateLink) && hasSaipen;
  const modesLabel = splitZaicodeMenuHeading(
    text("zaicode.saipenControls.modesLabel", "Modes — click: Core · Shift+click: helper"),
  );
  const modesHeading = parallelHint
    ? text("zaicode.saipenCompact.parallelWord", "PARALLEL:").replace(/:\s*$/, "")
    : modesLabel.heading;
  // Separators only between sections that are there.
  const hasSessionSection = showSessionWork || showAutoSwitches || selfWorking || Boolean(endActions);
  const cell = "h-6 w-full justify-center border border-border bg-selected px-1 text-ui-xs text-foreground hover:bg-hover";

  return (
    <div className="flex flex-col gap-1 pb-1" data-zaicode-more-menu>
      {lead}
      <ZaicodeComposerMenuEntries />
      {nightHunt}
      {hasSessionSection ? (
        <DropdownMenuLabel>{text("zaicode.saipenControls.sessionWork", "Session work")}</DropdownMenuLabel>
      ) : null}
      {showSessionWork ? (
        <div className="grid grid-cols-2 gap-1 px-2 [&>button]:w-full [&>button]:justify-center">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={disabled || !hasSaipen}
            onClick={onStep}
            data-zaicode-sound="saipen.step"
            data-composer-saipen-action
            aria-label={text("zaicode.saipenControls.stepAria", "Send cc — one SAIPEN continuation step")}
            title={text("zaicode.saipenControls.stepTitle", "cc — one saipen continue step in this session")}
            className={cell}
          >
            <span data-zaicode-action-word>STEP</span>
          </Button>
          {clearButton}
        </div>
      ) : null}
      {showAutoSwitches ? (
        <>
          <MenuRow label="Auto-Goal">{autoGoal}</MenuRow>
          <MenuRow label={text("zaicode.autoRetryButton.title", "Auto retry")}>{autoRetry}</MenuRow>
        </>
      ) : null}
      {selfWorking ? (
        <div className="px-2">
          <ZaicodeComposerWorkingFor sessionId={sessionId} running />
        </div>
      ) : null}
      {endActions ? <div className="flex flex-wrap items-center gap-1 px-2 empty:hidden">{endActions}</div> : null}
      {showModes ? (
        <>
          {hasSessionSection ? <DropdownMenuSeparator /> : null}
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 px-2 pt-1">
            <span
              className={parallelHint ? "text-ui-xs font-semibold text-[var(--zaicode-highlight,var(--color-warning))]" : "text-ui-xs font-semibold text-foreground"}
              title={
                parallelHint
                  ? text("zaicode.saipenCompact.parallelHint", "MAIN is working. Click sends Core work to MAIN; Shift+Click opens a supported read-only helper.")
                  : text("zaicode.saipenCompact.clickHint", "Click: Core commands in MAIN. Shift+Click: supported persistent helpers with their own OUTBOX.")
              }
            >
              {modesHeading}
            </span>
            {modesLabel.rule ? <span className="text-ui-xs text-foreground-subtlest">{modesLabel.rule}</span> : null}
          </div>
          {/* The row's own "MODES:" label is the heading above; its buttons become a grid of equal cells. */}
          <div className="px-2 [&_[data-zaicode-modes-label]]:hidden [&_[data-zaicode-saipen-modes]]:grid [&_[data-zaicode-saipen-modes]]:grid-cols-4 [&_[data-zaicode-saipen-modes]]:gap-1 [&_[data-zaicode-saipen-modes]>button]:h-6 [&_[data-zaicode-saipen-modes]>button]:px-1 [&_[data-zaicode-saipen-modes]>button]:text-ui-xs">
            <ZaicodeSaipenModesRow
              modes={modes}
              parallelHint={parallelHint}
              mainWorking={mainWorking}
              onMode={onMode}
              shiftPressed={shiftPressed}
            />
          </div>
        </>
      ) : null}
      {hasSessionSection || showModes ? <DropdownMenuSeparator /> : null}
      {showStateLink ? (
        <DropdownMenuItem
          className="text-ui-xs"
          onSelect={(event) => {
            event.preventDefault();
            onOpenState();
          }}
        >
          {text("zaicode.saipenCompact.openStateAria", "Open SAIPEN STATE, BOARD and LOG")}
        </DropdownMenuItem>
      ) : null}
      <MenuRow label={text("zaicode.saipenStatusExpanded.compactWord", "Compact")}>
        <ZaicodeComposerCompactToggle />
      </MenuRow>
    </div>
  );
}
