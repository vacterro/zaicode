import type { CSSProperties, ReactNode, MouseEventHandler } from "react";
import {
  ChevronsDownUp,
  ChevronsUpDown,
  Eraser,
  Play,
  StepForward,
  TriangleAlert,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { ZaicodeComposerPartsPanel } from "@/zaicode/ZaicodeComposerPartsPanel.js";
import { ZaicodeRightClickSettings } from "@/zaicode/ZaicodePrefControls.js";
import { ZaicodeRoleGlyph } from "@/zaicode/ZaicodeRoleGlyph.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  formatZaicodeModeTooltip,
  resolveZaicodeModeAction,
  type ZaicodeSaipenMode,
} from "@/zaicode/zaicodeMainSession.js";

/**
 * The compact SAIPEN strip (SRC-038): START, STEP, CLEAR and the modes as
 * small square icon buttons in one row; the words live in their tooltips.
 */

/** Compact <-> full; right-click lists every part of the strip. */
export function ZaicodeComposerCompactToggle() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const compact = useZaicodeComposerPrefs((state) => state.compact);
  const update = useZaicodeComposerPrefs((state) => state.update);
  return (
    <ZaicodeRightClickSettings
      title={fmt("zaicode.saipenCompact.messageBox")}
      preferenceKey="composer"
      hint={fmt("zaicode.saipenCompact.messageBoxHint")}
      side="top"
      align="end"
      panel={<ZaicodeComposerPartsPanel />}
      className="shrink-0"
    >
      <button
        type="button"
        className="flex size-6 shrink-0 items-center justify-center border border-border text-foreground-subtle hover:bg-hover hover:text-foreground"
        title={
          compact
            ? fmt("zaicode.saipenCompact.fullStripTitle")
            : fmt("zaicode.saipenCompact.compactTitle")
        }
        aria-pressed={compact}
        onClick={() => update({ compact: !compact })}
        data-zaicode-compact-toggle
      >
        {compact ? (
          <ChevronsUpDown className="size-3.5" />
        ) : (
          <ChevronsDownUp className="size-3.5" />
        )}
      </button>
    </ZaicodeRightClickSettings>
  );
}

export interface ZaicodeCompactMode extends ZaicodeSaipenMode {
  highlighted: boolean;
  dimmed: boolean;
}

export interface ZaicodeSaipenCompactRowProps {
  /** null hides the slot square. */
  slot: "main" | "side" | "none" | null;
  start: { label: string; disabled: boolean; onClick: MouseEventHandler<HTMLButtonElement> };
  step: { disabled: boolean; onClick: () => void };
  clear: { label: string; disabled: boolean; onClick: () => void };
  /** null hides the mode squares. */
  modes: readonly ZaicodeCompactMode[] | null;
  onMode: (mode: ZaicodeCompactMode, shiftKey: boolean) => void;
  shiftPressed?: boolean;
  blocker: string | null;
  /** null hides the phase chip. */
  chip: {
    text: string;
    onClick: () => void;
    title: string;
    style?: CSSProperties | undefined;
    state?: string | undefined;
    board: string | null;
  } | null;
  endActions?: ReactNode;
}

const SQUARE =
  "flex size-6 shrink-0 items-center justify-center border border-border bg-selected text-foreground hover:bg-hover disabled:opacity-40";

export function ZaicodeSaipenCompactRow(props: ZaicodeSaipenCompactRowProps) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const { slot, start, step, clear, modes, onMode, shiftPressed, blocker, chip, endActions } =
    props;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {slot ? (
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center border",
            slot === "main"
              ? "border-[var(--zaicode-highlight,var(--color-warning))] text-[var(--zaicode-highlight,var(--color-warning))]"
              : "border-dashed border-border text-foreground-subtlest",
          )}
          title={
            slot === "main"
              ? fmt("zaicode.saipenCompact.mainSlotTitle")
              : slot === "side"
                ? fmt("zaicode.saipenCompact.sideSlotTitle")
                : fmt("zaicode.saipenCompact.noMainTitle")
          }
        >
          {slot === "main" ? "◆" : "◇"}
        </span>
      ) : null}
      <CompactButton
        className={SQUARE}
        label={start.label}
        disabled={start.disabled}
        onClick={start.onClick}
        sound="saipen.start"
      >
        <Play className="size-3.5" />
      </CompactButton>
      <CompactButton
        className={SQUARE}
        label={fmt("zaicode.saipenCompact.stepLabel")}
        disabled={step.disabled}
        onClick={step.onClick}
        sound="saipen.step"
      >
        <StepForward className="size-3.5" />
      </CompactButton>
      <CompactButton
        className={SQUARE}
        label={clear.label}
        disabled={clear.disabled}
        onClick={clear.onClick}
        sound="saipen.clear"
      >
        <Eraser className="size-3.5" />
      </CompactButton>
      {modes ? (
        <>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />
          {modes.map((mode) => {
            const activeAction = resolveZaicodeModeAction(mode, Boolean(shiftPressed));
            return (
              <CompactButton
                key={mode.label}
                className={cn(
                  "flex size-6 shrink-0 items-center justify-center border text-ui-xs leading-none hover:bg-hover",
                  mode.highlighted
                    ? "border-[var(--zaicode-highlight,var(--color-warning))]"
                    : "border-border",
                  mode.dimmed && "opacity-50",
                )}
                label={formatZaicodeModeTooltip(mode, (id, values) => intl.formatMessage({ id }, values))}
                onClick={(event) => {
                  event.stopPropagation();
                  onMode(mode, event.shiftKey);
                }}
                sound="saipen.mode"
              >
                {activeAction.role ? (
                  <ZaicodeRoleGlyph role={activeAction.role} />
                ) : (
                  mode.label.slice(0, 2)
                )}
              </CompactButton>
            );
          })}
        </>
      ) : null}
      {blocker ? (
        <span
          className="flex size-6 shrink-0 items-center justify-center text-destructive"
          title={`BLOCKER: ${blocker}`}
        >
          <TriangleAlert className="size-3.5" />
        </span>
      ) : null}
      {chip ? (
        <button
          type="button"
          onClick={chip.onClick}
          aria-label={fmt("zaicode.saipenCompact.openStateAria")}
          className="shrink-0 border border-border px-1 leading-5 tabular-nums text-foreground"
          style={chip.style}
          data-zaicode-readiness={chip.state}
          title={chip.title}
        >
          {/* T-414: the phase and the ticket id are separate nodes so the density
              policy can shed the id at its narrowest level without changing what
              the chip does or losing the id from its title. */}
          <span data-zaicode-phase-word>{chip.text.split(" · ")[0]}</span>
          {chip.text.includes(" · ") ? (
            <span data-zaicode-phase-task> · {chip.text.split(" · ").slice(1).join(" · ")}</span>
          ) : null}
          {chip.board ? <span className="ml-1 text-foreground-subtlest">{chip.board}</span> : null}
        </button>
      ) : null}
      <ZaicodeComposerCompactToggle />
      {endActions}
    </div>
  );
}

/** A square icon button of the compact strip: the words live in its tooltip. */
function CompactButton({
  className,
  label,
  disabled,
  onClick,
  sound,
  children,
}: {
  className: string;
  label: string;
  disabled?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
  sound: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={className}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      data-zaicode-sound={sound}
    >
      {children}
    </button>
  );
}

/** One status line under the strip: NEXT / THEN / LAST. */
export function ZaicodeSaipenLine({
  label,
  tag,
  text,
  strong,
}: {
  label: string;
  tag?: string;
  text: string;
  strong?: boolean;
}) {
  return (
    <div
      className="flex min-w-0 items-center gap-1.5 truncate text-foreground-subtlest"
      title={tag ? `${tag} ${text}` : text}
    >
      <span className="shrink-0 font-medium text-foreground-subtle">{label}:</span>
      {tag ? <span className="shrink-0 text-foreground-subtle">{tag}</span> : null}
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          strong ? "text-foreground" : "text-foreground-subtle",
        )}
      >
        {text}
      </span>
    </div>
  );
}

export type ZaicodeStripMode = ZaicodeSaipenMode;

/** Stable Core buttons; Shift previews supported helpers and their parallel permission. */
export function ZaicodeSaipenModesRow({
  modes,
  parallelHint,
  mainWorking,
  onMode,
  shiftPressed,
}: {
  modes: readonly ZaicodeStripMode[];
  parallelHint: boolean;
  mainWorking: boolean;
  onMode: (mode: ZaicodeStripMode, shiftKey: boolean) => void;
  shiftPressed?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-1 text-foreground-subtlest"
      data-zaicode-saipen-modes
      data-zaicode-parallel={parallelHint ? "on" : undefined}
    >
      <span
        className={cn(
          "mr-1",
          parallelHint && "text-[var(--zaicode-highlight,var(--color-warning))]",
        )}
        data-zaicode-modes-label
        title={
          parallelHint
            ? fmt("zaicode.saipenCompact.parallelHint")
            : fmt("zaicode.saipenCompact.clickHint")
        }
      >
        {parallelHint ? fmt("zaicode.saipenCompact.parallelWord") : fmt("zaicode.saipenCompact.modesWord")}
      </span>
      {modes.map((mode) => {
        const action = resolveZaicodeModeAction(mode, Boolean(shiftPressed));
        const highlighted = action.parallel && (parallelHint || mainWorking);
        return (
          <button
            key={mode.label}
            type="button"
            className={cn(
              "flex shrink-0 items-center justify-center border px-1.5 leading-4 hover:bg-hover hover:text-foreground",
              highlighted
                ? "border-[var(--zaicode-highlight,var(--color-warning))] text-foreground"
                : "border-border text-foreground-subtle",
              parallelHint && !action.parallel && "opacity-50",
            )}
            title={formatZaicodeModeTooltip(mode, (id, values) => intl.formatMessage({ id }, values))}
            aria-label={mode.label}
            onClick={(event) => {
              event.stopPropagation();
              onMode(mode, event.shiftKey);
            }}
            data-zaicode-sound="saipen.mode"
          >
            <span data-zaicode-mode-word>{mode.label}</span>
            <span data-zaicode-mode-short>{mode.label.slice(0, 2)}</span>
          </button>
        );
      })}
    </div>
  );
}

export function ZaicodeSaipenSlotBadge({ isMain, isSideSlot, mainWorking, onOpenMain }: {
  isMain: boolean; isSideSlot: boolean; mainWorking: boolean; onOpenMain: () => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return isMain ? (
    <span
      className="shrink-0 border border-[var(--zaicode-highlight,var(--color-warning))] px-1 text-[var(--zaicode-highlight,var(--color-warning))]"
      title={fmt("zaicode.saipenCompact.mainBadgeTitle")}
      data-zaicode-slot="main"
    >
      <span data-zaicode-slot-word>{fmt("zaicode.saipenCompact.mainWord")}</span>
      <span data-zaicode-slot-short>◆</span>
    </span>
  ) : isSideSlot ? (
    <button
      type="button"
      className="shrink-0 border border-border px-1 text-foreground-subtle hover:bg-hover hover:text-foreground"
      title={mainWorking ? fmt("zaicode.saipenCompact.mainWorkingTitle") : fmt("zaicode.saipenCompact.mainIdleTitle")}
      onClick={onOpenMain}
      data-zaicode-slot="side"
    >
      <span data-zaicode-slot-word>{mainWorking ? fmt("zaicode.saipenCompact.sideWorking") : fmt("zaicode.saipenCompact.sideToMain")}</span>
      <span data-zaicode-slot-short>◇</span>
    </button>
  ) : (
    <span
      className="shrink-0 border border-dashed border-border px-1 text-foreground-subtlest"
      title={fmt("zaicode.saipenCompact.noMainBadgeTitle")}
      data-zaicode-slot="none"
    >
      <span data-zaicode-slot-word>{fmt("zaicode.saipenCompact.mainQuestion")}</span>
      <span data-zaicode-slot-short>◇</span>
    </span>
  );

}
