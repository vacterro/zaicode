import type { ReactNode } from "react";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";
import { ZaicodeComposerWorkingFor } from "@/zaicode/ZaicodeComposerWorkingFor.js";
import { ZaicodeComposerCompactToggle } from "./ZaicodeSaipenCompact.js";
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
 * T-812: the body of the strip's ⋯ More menu. Each section has one heading,
 * CLEAR is a full-width cell and every toggle has its name beside it.
 */
export function ZaicodeComposerMoreMenuBody({
  lead,
  hasSaipen,
  nightHunt,
  clearButton,
  autoGoal,
  autoRetry,
  sessionId,
  selfWorking,
  endActions,
  onOpenState,
}: {
  /** What the menu offers first. */
  lead?: ReactNode;
  hasSaipen: boolean;
  /** T-828: always here, whether or not its button stands in the message box. */
  nightHunt: ReactNode;
  clearButton: ReactNode;
  /** The Auto-Goal and Auto retry switches, keyed to the project by the strip. */
  autoGoal: ReactNode;
  autoRetry: ReactNode;
  sessionId?: string | null;
  selfWorking: boolean;
  endActions?: ReactNode;
  onOpenState: () => void;
}) {
  const { intl } = useZCodeIntl();
  const text = (id: string, defaultMessage: string) => intl.formatMessage({ id, defaultMessage });
  // T-812: every section can be switched off (Settings -> Layout & home, or right-click the ⋯ menu's compact button).
  const showSessionWork = useZaicodeComposerPrefs((state) => state.menuSessionWork);
  const showAutoSwitches = useZaicodeComposerPrefs((state) => state.menuAutoSwitches);
  // The pane link speaks about the SAIPEN store; a project without one has none.
  const showStateLink = useZaicodeComposerPrefs((state) => state.menuStateLink) && hasSaipen;
  // Separators only between sections that are there.
  const hasSessionSection = showSessionWork || showAutoSwitches || selfWorking || Boolean(endActions);

  return (
    <div className="flex flex-col gap-1 pb-1" data-zaicode-more-menu>
      {lead}
      <ZaicodeComposerMenuEntries />
      {nightHunt}
      {hasSessionSection ? (
        <DropdownMenuLabel>{text("zaicode.saipenControls.sessionWork", "Session work")}</DropdownMenuLabel>
      ) : null}
      {showSessionWork ? (
        <div className="grid grid-cols-1 gap-1 px-2 [&>button]:w-full [&>button]:justify-center">{clearButton}</div>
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
      {hasSessionSection ? <DropdownMenuSeparator /> : null}
      {showStateLink ? (
        <DropdownMenuItem
          className="text-ui-xs"
          onSelect={(event) => {
            event.preventDefault();
            onOpenState();
          }}
        >
          {text("zaicode.saipenTasks.openPane", "Open SAIPEN pane")}
        </DropdownMenuItem>
      ) : null}
      <MenuRow label={text("zaicode.saipenStatusExpanded.compactWord", "Compact")}>
        <ZaicodeComposerCompactToggle />
      </MenuRow>
    </div>
  );
}
