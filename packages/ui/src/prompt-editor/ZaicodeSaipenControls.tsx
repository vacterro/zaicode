/* oxlint-disable eslint(max-lines) -- saipen controls bar wiring */
import { openZaicodeSaipenView } from "@/zaicode/zaicodeActions.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { ChevronDown, Eraser, Moon, Play, Power } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ZAICODE_SAIPEN_CONTINUE_COMMAND,
  isZaicodeClearInFlight,
  useZaicodeAfterClear,
  useZaicodeClearSession,
  deliverZaicodePendingCommand,
  hasZaicodePendingCommand,
  useZaicodeFreshSession,
  useZaicodePendingCommand,
  useZaicodeSaipenRefresh,
  useZaicodeSaipenStore,
  zaicodeClearFailureCopy,
} from "@/zaicode/zaicodeSaipen.js";
import {
  ZaicodeSaipenSwitchMenuItems,
  useZaicodeSaipenTurnOff,
  useZaicodeSaipenTurnOn,
} from "@/zaicode/ZaicodeSaipenSwitchMenu.js";
import { canSwitchZaicodeSaipen, useZaicodeSaipenOn } from "@/zaicode/zaicodeSaipenSwitch.js";
import { useZaicodeProjectRuntime, zaicodeSaipenHeadline } from "@/zaicode/zaicodeProjectRuntime.js";
import { useZaicodeRunningSessions } from "@/zaicode/zaicodeSidebarPrefs.js";
import { useZaicodeUiPrefs } from "@/zaicode/zaicodeUiPrefs.js";
import { registerZaicodeHotkeyHandler } from "@/zaicode/zaicodeHotkeys.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { resolveWorkspaceKey } from "@zcode/shared";
import { ZaicodeAutoGoalButton } from "@/zaicode/ZaicodeAutoGoalButton.js";
import { ZaicodeAutoRetryButton } from "@/zaicode/ZaicodeAutoRetryButton.js";
import { ZaicodeSaipenTasksButton } from "@/zaicode/ZaicodeSaipenTasksButton.js";
import { ZaicodeSaipenStyleButton, canSetZaicodeSaipenStyle } from "@/zaicode/ZaicodeSaipenStyleButton.js";
import { ZaicodeComposerMoreMenuBody } from "./ZaicodeComposerMoreMenu.js";
import { useZaicodeComposerMenuPresence } from "./zaicodeComposerMenuEntries.js";
import { ZaicodeSaipenLine } from "./ZaicodeSaipenCompact.js";
import { planZaicodeStart } from "./zaicodeStartPlan.js";
import { ZAICODE_NIGHT_HUNT_COMMAND } from "@/zaicode/zaicodeNightHunt.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** T-826: the strip is one item of the composer band row; it sizes to its own content. */
const STRIP_CLASS = "flex min-w-0 max-w-full flex-col gap-1 text-ui-xs";
/** Text lines keep a full-width line of their own, above the controls row. */
const NOTES_BAND_CLASS = "order-first flex min-w-0 basis-full flex-col gap-0.5 text-ui-xs";
const BUTTON_CLASS =
  "h-6 shrink-0 border border-border bg-selected px-3 text-ui-xs text-foreground hover:bg-hover";

/**
 * ZAICODE SAIPEN strip above the composer toolbar, for a project with a
 * SAIPEN store (`saipen json`):
 *
 *   [⏻] [CONTINUE] [goal · task  done/total ▾] [STYLE ▾]      [NIGHTHUNT] [⋯]
 *
 * ⏻ switches SAIPEN off for this project (and back on); CONTINUE sends `cc`
 * in this session (Shift+click empties the session first); the goal chip opens
 * the goal, its next step and every task; STYLE writes SAIPEN's `style.md`.
 * A project without a store shows no strip, only the ⋯ menu in the toolbar.
 */
export function ZaicodeSaipenControls({
  workspacePath,
  workspaceIdentity,
  sessionId,
  disabled,
  onCommand,
  endActions,
  quietMenuSlot,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId?: string | null;
  disabled: boolean;
  onCommand: (command: string) => boolean | void | Promise<boolean | void>;
  onDirectCommand?: (command: string) => Promise<boolean | void> | boolean | void;
  queueCount?: number;
  endActions?: ReactNode;
  /** T-802: the toolbar's place for the ⋯ menu when a project without SAIPEN shows no strip. */
  quietMenuSlot?: HTMLElement | null;
}) {
  const { intl } = useZCodeIntl();
  useZaicodeComposerMenuPresence();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const text = (id: string, defaultMessage: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id, defaultMessage }, values);
  const saipenOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity, sessionId);
  // The store is read whatever the switch says: an OFF project with a store still shows its switch.
  const store = useZaicodeSaipenStore(workspacePath, workspaceIdentity);
  const saipen = saipenOn ? store : null;
  const refresh = useZaicodeSaipenRefresh(workspacePath, workspaceIdentity);
  const turnOn = useZaicodeSaipenTurnOn({ workspacePath, workspaceIdentity, sessionId });
  const turnOff = useZaicodeSaipenTurnOff({ workspacePath, workspaceIdentity, sessionId });
  const canSwitch = canSwitchZaicodeSaipen(workspaceIdentity);
  const composer = useZaicodeComposerPrefs();
  // T-41: the chip shows the read model's one verdict (SAIPEN + what runs here).
  const runtime = useZaicodeProjectRuntime(workspacePath, workspaceIdentity, saipen);
  const selfWorking = useZaicodeRunningSessions((state) =>
    sessionId ? state.sessions.some((session) => session.sessionId === sessionId) : false,
  );
  const openFreshSession = useZaicodeFreshSession((state) => state.open);

  const sendWork = (command: string) => {
    // T-412: the acknowledgement may be asynchronous. The composer shows the
    // host's refusal; here we only keep the promise from going unhandled.
    const result = onCommand(command);
    if (result instanceof Promise) {
      void result.catch((error: unknown) => {
        toast(error instanceof Error ? error.message : fmt("zaicode.saipenControls.commandRefused"), {
          variant: "warning",
        });
      });
    }
  };
  // T-318 Shift+CONTINUE: the pane arms `cc` once the in-place clear is
  // acknowledged; this composer is the one that submits it, like any command.
  const afterClear = useZaicodeAfterClear((state) => state.request);
  const takeAfterClear = useZaicodeAfterClear((state) => state.take);
  useEffect(() => {
    if (!afterClear || disabled || !sessionId || afterClear.sessionId !== sessionId) return;
    const command = takeAfterClear(sessionId);
    if (command) sendWork(command);
  }, [afterClear, disabled, sendWork, sessionId, takeAfterClear]);

  // The project row START opens a fresh draft and queues `cc` for it: this
  // composer sends it once it can submit and the shell has finished the switch.
  // A refused send puts the command back for the next attempt.
  const pendingTarget = { workspaceIdentity, sessionId: sessionId ?? null };
  const hasPending = useZaicodePendingCommand((state) =>
    hasZaicodePendingCommand(state, workspacePath, pendingTarget),
  );
  const freshRequestOpen = useZaicodeFreshSession((state) => state.request !== null);
  useEffect(() => {
    if (!hasPending || disabled || freshRequestOpen) return;
    deliverZaicodePendingCommand(workspacePath, { workspaceIdentity, sessionId: sessionId ?? null }, onCommand);
  }, [disabled, freshRequestOpen, hasPending, onCommand, sessionId, workspaceIdentity, workspacePath]);

  const clearMode = useZaicodeUiPrefs((state) => state.clearMode);
  const requestClear = useZaicodeClearSession((state) => state.clear);
  const proceed = (event?: { shiftKey: boolean }) => {
    const plan = planZaicodeStart({
      shiftKey: Boolean(event?.shiftKey),
      disabled,
      sessionId: sessionId ?? null,
    });
    if (plan.kind === "send") sendWork(ZAICODE_SAIPEN_CONTINUE_COMMAND);
    else if (plan.kind === "clearThenSend" && sessionId) requestClear(sessionId, ZAICODE_SAIPEN_CONTINUE_COMMAND);
  };
  // T-562: the click is answered immediately from the operation's own phase, so
  // the strip can never look like it ignored the press while the Host works.
  const clearOperation = useZaicodeClearSession((state) => (sessionId ? state.operations[sessionId] : undefined));
  const clearInFlight = isZaicodeClearInFlight(clearOperation);
  const clear = () => {
    if (!sessionId || clearInFlight) return;
    if (clearMode === "new") openFreshSession(workspacePath, workspaceIdentity, null);
    else requestClear(sessionId);
  };
  // A refused or unconfirmed CLEAR must say why; one line per operation, so a
  // re-render (or a second pane) cannot repeat the same toast.
  const announcedClearRef = useRef<string | null>(null);
  useEffect(() => {
    if (!clearOperation || clearOperation.phase !== "failed") return;
    if (announcedClearRef.current === clearOperation.operationId) return;
    announcedClearRef.current = clearOperation.operationId;
    toast(fmt("zaicode.saipenControls.clearFailedToast", { reason: zaicodeClearFailureCopy(clearOperation) }), {
      variant: "warning",
    });
  }, [clearOperation]);
  const clearTitle =
    clearMode === "new" ? fmt("zaicode.saipenControls.clearNewTitle") : fmt("zaicode.saipenControls.clearEmptyTitle");
  const clearButton = (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      disabled={!sessionId || clearInFlight}
      onClick={clear}
      data-zaicode-sound="saipen.clear"
      data-composer-saipen-action
      data-zaicode-clear-phase={clearOperation?.phase ?? "idle"}
      aria-busy={clearInFlight}
      aria-label={
        clearInFlight
          ? fmt("zaicode.saipenControls.clearingAria")
          : clearMode === "new"
            ? fmt("zaicode.saipenControls.clearNewAria")
            : fmt("zaicode.saipenControls.clearEmptyAria")
      }
      title={clearInFlight ? fmt("zaicode.saipenControls.clearingTitle") : clearTitle}
      className={BUTTON_CLASS}
    >
      <span data-zaicode-action-word>
        {clearInFlight ? fmt("zaicode.saipenControls.clearingWord") : fmt("zaicode.saipenControls.clearWord")}
      </span>
      <Eraser data-zaicode-action-short className="size-3.5" />
    </Button>
  );

  // CONTINUE / CLEAR hotkeys act on the composer that has focus: the strip
  // re-registers (and so wins) whenever focus enters its composer.
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      // The form, not the parent: the strip shares its row with the toolbar (T-826).
      const host = stripRef.current?.closest("form");
      if (host && event.target instanceof Node && host.contains(event.target)) setFocusTick((tick) => tick + 1);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  const canContinue = Boolean(saipen) && !disabled;
  const nightHunt = () => {
    if (!disabled) sendWork(ZAICODE_NIGHT_HUNT_COMMAND);
  };
  const hotkeyActions = useRef({ proceed, clear, canContinue, nightHunt });
  hotkeyActions.current = { proceed, clear, canContinue, nightHunt };
  useEffect(() => {
    const unregister = [
      registerZaicodeHotkeyHandler("saipen.start", () => {
        if (hotkeyActions.current.canContinue) hotkeyActions.current.proceed();
      }),
      registerZaicodeHotkeyHandler("saipen.clear", () => hotkeyActions.current.clear()),
      registerZaicodeHotkeyHandler("composer.nightHunt", () => hotkeyActions.current.nightHunt()),
    ];
    return () => unregister.forEach((dispose) => dispose());
  }, [focusTick]);

  const [moreOpen, setMoreOpen] = useState(false);
  const composerKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  const nightHuntHint = fmt("zaicode.nightHunt.hint");
  const nightHuntButton = composer.showNightHunt ? (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      disabled={disabled}
      onClick={nightHunt}
      data-zaicode-sound="saipen.start"
      data-composer-saipen-action
      data-zaicode-night-hunt=""
      aria-label={`NIGHTHUNT. ${nightHuntHint}`}
      title={nightHuntHint}
      className={BUTTON_CLASS}
    >
      <span data-zaicode-action-word>NIGHTHUNT</span>
      <Moon data-zaicode-action-short className="size-3.5" aria-hidden="true" />
    </Button>
  ) : null;
  const moreMenu = (
    <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 px-1.5 text-foreground-subtle hover:text-foreground"
          title={fmt("zaicode.saipenControls.moreTitle")}
          aria-label={fmt("zaicode.saipenControls.moreAria")}
          aria-expanded={moreOpen}
          data-zaicode-composer-more=""
        >
          ⋯
          <ChevronDown className="size-3" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="w-72 max-w-[90vw]">
        <ZaicodeComposerMoreMenuBody
          hasSaipen={Boolean(saipen)}
          nightHunt={
            <DropdownMenuItem
              className="gap-2 text-ui-xs"
              disabled={disabled}
              title={nightHuntHint}
              onSelect={nightHunt}
              data-zaicode-night-hunt-item=""
            >
              <Moon className="size-3.5" aria-hidden="true" />
              NIGHTHUNT
            </DropdownMenuItem>
          }
          clearButton={clearButton}
          autoGoal={<ZaicodeAutoGoalButton workspaceKey={composerKey} sessionId={sessionId} />}
          autoRetry={<ZaicodeAutoRetryButton projectKey={composerKey} sessionId={sessionId} />}
          sessionId={sessionId}
          selfWorking={Boolean(selfWorking)}
          endActions={endActions}
          onOpenState={() => openZaicodeSaipenView(workspacePath, workspaceIdentity)}
        />
        <ZaicodeSaipenSwitchMenuItems
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          sessionId={sessionId}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // A project without a SAIPEN store: no strip, the ⋯ menu sits in the toolbar.
  if (!store && saipenOn) {
    if (nightHuntButton) {
      return (
        <div ref={stripRef} className={STRIP_CLASS}>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {nightHuntButton}
            {moreMenu}
          </div>
        </div>
      );
    }
    // The hidden mark keeps the strip's place in this composer for the focus-bound hotkeys.
    return (
      <>
        <div ref={stripRef} hidden />
        {quietMenuSlot ? createPortal(moreMenu, quietMenuSlot) : null}
      </>
    );
  }

  const powerButton = canSwitch ? (
    <button
      type="button"
      className={`flex h-6 shrink-0 items-center gap-1 border px-1.5 text-ui-xs hover:bg-hover ${
        saipenOn
          ? "border-[var(--zaicode-highlight,var(--color-warning))] text-[var(--zaicode-highlight,var(--color-warning))]"
          : "border-border text-foreground-subtle"
      }`}
      aria-pressed={saipenOn}
      data-zaicode-saipen-power={saipenOn ? "on" : "off"}
      data-zaicode-sound="saipen.mode"
      title={
        saipenOn
          ? text("zaicode.saipenPower.onTitle", "SAIPEN is on in this project. Click: switch it off (the store stays untouched)")
          : text("zaicode.saipenPower.offTitle", "SAIPEN is off here. Click: switch it on")
      }
      onClick={() => void (saipenOn ? turnOff() : turnOn())}
    >
      <Power className="size-3.5" aria-hidden="true" />
      <span data-zaicode-action-word>
        {saipenOn ? "SAIPEN" : text("zaicode.saipenPower.offWord", "SAIPEN OFF")}
      </span>
    </button>
  ) : null;

  if (!saipen) {
    // Switched off: the switch, and the session's own tools.
    return (
      <div ref={stripRef} className={STRIP_CLASS} data-zaicode-saipen-strip data-zaicode-saipen-off="">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {powerButton}
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {nightHuntButton}
            {moreMenu}
          </span>
        </div>
      </div>
    );
  }

  const headline = zaicodeSaipenHeadline(saipen)!;
  const chipColor = saipen.readError ? "var(--color-destructive)" : (runtime?.color ?? null);
  const chipStyle: CSSProperties | undefined = chipColor
    ? {
        borderColor: chipColor,
        color: `color-mix(in srgb, ${chipColor} 70%, var(--color-foreground))`,
        background: `color-mix(in srgb, ${chipColor} 14%, transparent)`,
      }
    : undefined;
  const chipTitle = [
    saipen.readError ?? null,
    runtime ? `${runtime.verdict.label}: ${runtime.verdict.reason}` : null,
    headline.nextAction ? fmt("zaicode.saipenLine.clipboardNext", { action: headline.nextAction }) : null,
    headline.nextTicket
      ? fmt("zaicode.saipenLine.clipboardThen", { id: headline.nextTicket.id, title: headline.nextTicket.title })
      : null,
    saipen.updated ? fmt("zaicode.saipenControls.stateUpdated", { when: saipen.updated }) : null,
  ]
    .filter(Boolean)
    .join("\n");
  const showsNext = composer.compact ? composer.compactNext : composer.showNext;
  const blocker = composer.showBlocker && !runtime?.snapshot.blockerSeen ? headline.blocker : null;
  const continueHint = text(
    "zaicode.saipenContinue.title",
    "cc: SAIPEN continues the open goal in THIS session. Shift+click: empties this session first.",
  );

  return (
    <>
      <div ref={stripRef} className={STRIP_CLASS} data-zaicode-saipen-strip>
        <div className="flex min-w-0 flex-wrap items-center gap-1" data-zaicode-saipen-band>
          {powerButton}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={proceed}
            data-zaicode-sound="saipen.start"
            data-composer-saipen-action
            data-zaicode-saipen-continue=""
            aria-label={continueHint}
            title={continueHint}
            className={BUTTON_CLASS}
          >
            <span data-zaicode-action-word>{text("zaicode.saipenContinue.word", "CONTINUE")}</span>
            <Play data-zaicode-action-short className="size-3.5" />
          </Button>
          {composer.showPhase ? (
            <ZaicodeSaipenTasksButton
              saipen={saipen}
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              chipStyle={chipStyle}
              readiness={runtime?.verdict.state}
              title={chipTitle}
            />
          ) : null}
          {canSetZaicodeSaipenStyle() ? (
            <ZaicodeSaipenStyleButton
              projectPath={workspacePath}
              style={saipen.v1?.style ?? null}
              hasProjectStore={Boolean(saipen.v1?.store)}
              onChanged={refresh}
            />
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {nightHuntButton}
            {moreMenu}
          </span>
        </div>
      </div>
      {blocker || (showsNext && headline.nextAction) ? (
        <div className={NOTES_BAND_CLASS} data-zaicode-saipen-notes-band>
          {blocker ? (
            <span className="min-w-0 truncate text-destructive" title={blocker}>
              {fmt("zaicode.saipenControls.blockerPrefix", { blocker })}
            </span>
          ) : null}
          {showsNext && headline.nextAction ? (
            <ZaicodeSaipenLine label={fmt("zaicode.saipenLine.next")} text={headline.nextAction} strong />
          ) : null}
        </div>
      ) : null}
    </>
  );
}
