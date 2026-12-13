/* oxlint-disable eslint(max-lines) -- saipen controls bar wiring */
import { openZaicodeSaipenView } from "@/zaicode/zaicodeActions.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { ChevronDown, Eraser, Moon, Play } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ZAICODE_SAIPEN_START_COMMAND,
  isZaicodeClearInFlight,
  useZaicodeAfterClear,
  useZaicodeClearSession,
  zaicodeClearFailureCopy,
  useZaicodeFreshSession,
  useZaicodeOpenSession,
  useZaicodeSaipen,
} from "@/zaicode/zaicodeSaipen.js";
import {
  ZaicodeSaipenSwitchMenuItems,
  useZaicodeSaipenTurnOn,
} from "@/zaicode/ZaicodeSaipenSwitchMenu.js";
import { useZaicodeSaipenOn } from "@/zaicode/zaicodeSaipenSwitch.js";
import {
  useZaicodeProjectRuntime,
  zaicodeSaipenHeadline,
} from "@/zaicode/zaicodeProjectRuntime.js";
import {
  ZAICODE_SAIPEN_MODES,
  useZaicodeMainSessionId,
  useZaicodeMainSessions,
  zaicodeMainSessionKey,
} from "@/zaicode/zaicodeMainSession.js";
import { useZaicodeRunningSessions } from "@/zaicode/zaicodeSidebarPrefs.js";
import { useZaicodeActiveEngine, useZaicodeEngines } from "@/zaicode/zaicodeEngines.js";
import { routeZaicodeSubscriptionPrompt } from "@/zaicode/zaicodeSubscriptionRoute.js";
import { useZaicodeSessionRoles } from "@/zaicode/zaicodeSessionRoles.js";
import { useZaicodeUiPrefs } from "@/zaicode/zaicodeUiPrefs.js";
import { registerZaicodeHotkeyHandler } from "@/zaicode/zaicodeHotkeys.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { resolveWorkspaceKey } from "@zcode/shared";
import { ZaicodeAutoGoalButton } from "@/zaicode/ZaicodeAutoGoalButton.js";
import { ZaicodeAutoRetryButton } from "@/zaicode/ZaicodeAutoRetryButton.js";
import { ZaicodeComposerMoreMenuBody } from "./ZaicodeComposerMoreMenu.js";
import { useZaicodeComposerMenuPresence } from "./zaicodeComposerMenuEntries.js";
import { ZaicodeSaipenLine, ZaicodeSaipenSlotBadge } from "./ZaicodeSaipenCompact.js";
import { useZaicodeModeCommands } from "./useZaicodeModeCommands.js";
import { planZaicodeStart, zaicodeStartCopy } from "./zaicodeStartPlan.js";
import { ZAICODE_NIGHT_HUNT_COMMAND } from "@/zaicode/zaicodeNightHunt.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** T-826: the strip is one item of the composer band row; it sizes to its own content. */
const STRIP_CLASS = "flex min-w-0 max-w-full flex-col gap-1 text-ui-xs";
/** Text lines keep a full-width line of their own, above the controls row. */
const NOTES_BAND_CLASS = "order-first flex min-w-0 basis-full flex-col gap-0.5 text-ui-xs";

/**
 * ZAICODE SAIPEN strip above the composer toolbar.
 *
 * Every project has one MAIN session (the "iron slot"): START sends
 * `/goal cc all` (continue and close every ticket that needs no human) in the
 * session that has focus -- a plain click never opens a new one; Shift+click
 * empties that session first and sends the goal once the clear is done; STEP
 * sends one `cc` here; CLEAR empties this session in place (Settings can switch
 * it to "open a new session"). Other sessions are side slots: while MAIN is
 * working, the subSaipens that are safe to run next to it (WIKI, TRANSL, TEST,
 * HUNT) are highlighted on Shift, so helper work stays separate from Core. The phase
 * chip is tinted by board state (red blocked, gold working, green done).
 * Projects without `.saipen/` get a one-click INIT.
 */
export function ZaicodeSaipenControls({
  workspacePath,
  workspaceIdentity,
  sessionId,
  disabled,
  onCommand,
  onDirectCommand,
  queueCount,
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
  const fmt = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const saipen = useZaicodeSaipen(workspacePath, workspaceIdentity, sessionId);
  const saipenOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity, sessionId);
  const turnSaipenOn = useZaicodeSaipenTurnOn({ workspacePath, workspaceIdentity, sessionId });
  const composer = useZaicodeComposerPrefs();
  // T-41: the chip shows the read model's one verdict (SAIPEN projection + what runs here).
  const runtime = useZaicodeProjectRuntime(workspacePath, workspaceIdentity, saipen);
  const mainKey = zaicodeMainSessionKey(workspacePath, workspaceIdentity);
  const mainId = useZaicodeMainSessionId(mainKey);
  const armMain = useZaicodeMainSessions((state) => state.arm);
  const setMain = useZaicodeMainSessions((state) => state.setMain);
  const claimIfArmed = useZaicodeMainSessions((state) => state.claimIfArmed);
  const openSession = useZaicodeOpenSession((state) => state.open);
  const mainWorking = useZaicodeRunningSessions((state) =>
    mainId ? state.sessions.some((session) => session.sessionId === mainId) : false,
  );
  // "Working for" readout signal (was beside Send): this session is running.
  // Derived here from the same running-sessions store the sidebar reads, so
  // the menu entry matches the old always-visible readout without a new prop
  // threaded through ChatPromptEditor.
  const selfWorking = useZaicodeRunningSessions((state) =>
    sessionId ? state.sessions.some((session) => session.sessionId === sessionId) : false,
  );
  const openFreshSession = useZaicodeFreshSession((state) => state.open);
  const { shiftPressed, runMode } = useZaicodeModeCommands({
    workspacePath,
    workspaceIdentity,
    sessionId,
    mainId,
    mainKey,
    mainWorking,
    disabled,
    onCommand,
    onDirectCommand,
    queueCount,
  });
  // START 从草稿发出后，草稿一旦变成真实会话，就成为本项目的 MAIN。
  const claimRoleIfArmed = useZaicodeSessionRoles((state) => state.claimIfArmed);
  useEffect(() => {
    if (sessionId) {
      claimIfArmed(mainKey, sessionId);
      claimRoleIfArmed(mainKey, sessionId);
    }
  }, [claimIfArmed, claimRoleIfArmed, mainKey, sessionId]);

  const activeEngineId = useZaicodeActiveEngine();
  const engineAccount =
    useZaicodeEngines().accounts.find((account) => account.id === activeEngineId) ?? null;
  const isMain = Boolean(sessionId) && sessionId === mainId;
  const isSideSlot = Boolean(mainId) && !isMain;
  const parallelHint = mainWorking && isSideSlot;

  /** Sends a SAIPEN work command; the first one in a project without MAIN makes this session MAIN. */
  const sendWork = (command: string) => {
    if (!mainId) {
      if (sessionId) setMain(mainKey, sessionId);
      else armMain(mainKey);
    }
    // T-412: the acknowledgement may be asynchronous. The composer shows the
    // host's refusal; here we only keep the promise from going unhandled.
    const result = onCommand(command);
    if (result instanceof Promise) {
      void result.catch((error: unknown) => {
        toast(
          error instanceof Error ? error.message : fmt("zaicode.saipenControls.commandRefused"),
          {
            variant: "warning",
          },
        );
      });
    }
  };
  // T-318 Shift+START: the pane arms the goal once the in-place clear is
  // acknowledged; this composer is the one that submits it, like any command.
  const afterClear = useZaicodeAfterClear((state) => state.request);
  const takeAfterClear = useZaicodeAfterClear((state) => state.take);
  useEffect(() => {
    if (!afterClear || disabled || !sessionId || afterClear.sessionId !== sessionId) return;
    const command = takeAfterClear(sessionId);
    if (command) sendWork(command);
  }, [afterClear, disabled, sendWork, sessionId, takeAfterClear]);
  const start = (event?: { shiftKey: boolean }) => {
    const plan = planZaicodeStart({
      shiftKey: Boolean(event?.shiftKey),
      disabled,
      sessionId: sessionId ?? null,
      engineAccount,
    });
    // A subscription engine picked on the sidebar: START runs its CLI as a worker in this project.
    if (plan.kind === "worker" && engineAccount) {
      routeZaicodeSubscriptionPrompt(engineAccount, workspacePath);
      return;
    }
    if (plan.kind === "send") {
      sendWork(ZAICODE_SAIPEN_START_COMMAND);
      return;
    }
    if (plan.kind === "clearThenSend" && sessionId) {
      // Shift: wipe THIS session in place (never a new one), then let the pane
      // hand the goal back to this composer once the clear is acknowledged.
      requestClear(sessionId, ZAICODE_SAIPEN_START_COMMAND);
    }
  };
  const buttonClass =
    "h-6 shrink-0 border border-border bg-selected px-3 text-ui-xs text-foreground hover:bg-hover";
  const startCopy = zaicodeStartCopy(engineAccount);

  const clearMode = useZaicodeUiPrefs((state) => state.clearMode);
  const requestClear = useZaicodeClearSession((state) => state.clear);
  // T-562: the click is answered immediately from the operation's own phase, so
  // the strip can never look like it ignored the press while the Host works.
  const clearOperation = useZaicodeClearSession((state) =>
    sessionId ? state.operations[sessionId] : undefined,
  );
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
    toast(
      fmt("zaicode.saipenControls.clearFailedToast", {
        reason: zaicodeClearFailureCopy(clearOperation),
      }),
      { variant: "warning" },
    );
  }, [clearOperation]);
  const clearTitle =
    clearMode === "new"
      ? fmt("zaicode.saipenControls.clearNewTitle")
      : fmt("zaicode.saipenControls.clearEmptyTitle");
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
      className={buttonClass}
    >
      <span data-zaicode-action-word>
        {clearInFlight
          ? fmt("zaicode.saipenControls.clearingWord")
          : fmt("zaicode.saipenControls.clearWord")}
      </span>
      <Eraser data-zaicode-action-short className="size-3.5" />
    </Button>
  );

  // START / STEP / CLEAR hotkeys act on the composer that has focus: the strip
  // re-registers (and so wins) whenever focus enters its composer.
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      // The form, not the parent: the strip shares its row with the toolbar (T-826).
      const host = stripRef.current?.closest("form");
      if (host && event.target instanceof Node && host.contains(event.target))
        setFocusTick((tick) => tick + 1);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  const canStep = Boolean(saipen) && !disabled;
  const nightHunt = () => {
    if (!disabled) sendWork(ZAICODE_NIGHT_HUNT_COMMAND);
  };
  const hotkeyActions = useRef({ start, step: () => sendWork("cc"), clear, canStep, nightHunt });
  hotkeyActions.current = { start, step: () => sendWork("cc"), clear, canStep, nightHunt };
  useEffect(() => {
    const unregister = [
      registerZaicodeHotkeyHandler("saipen.start", () => hotkeyActions.current.start()),
      registerZaicodeHotkeyHandler("saipen.step", () => {
        if (hotkeyActions.current.canStep) hotkeyActions.current.step();
      }),
      registerZaicodeHotkeyHandler("saipen.clear", () => hotkeyActions.current.clear()),
      registerZaicodeHotkeyHandler("composer.nightHunt", () => hotkeyActions.current.nightHunt()),
    ];
    return () => unregister.forEach((dispose) => dispose());
  }, [focusTick]);

  const slotBadge = (
    <ZaicodeSaipenSlotBadge
      isMain={isMain}
      isSideSlot={isSideSlot}
      mainWorking={mainWorking}
      onOpenMain={() => mainId && openSession(workspacePath, workspaceIdentity, mainId)}
    />
  );

  const orderedModes = ZAICODE_SAIPEN_MODES;

  // Calm operator pass: the strip's secondary work (STEP / CLEAR / modes /
  // Director / OUTBOX / Auto-Goal / Auto-retry / working-for) lives ONE click
  // away behind "⋯ More" instead of two always-visible rows of small buttons.
  // The menu renders those exact components (same handlers, same testids) —
  // opening nothing keeps them out of the tree exactly as before.
  const [moreOpen, setMoreOpen] = useState(false);
  // A project without SAIPEN: one action, as a button of the strip or as the ⋯ menu's first line.
  const offerWord = saipenOn ? "INIT SAIPEN" : fmt("zaicode.saipenSwitch.turnOn");
  const offerHint = fmt(
    saipenOn ? "zaicode.saipenControls.initTitle" : "zaicode.saipenSwitch.turnOnHint",
  );
  const acceptOffer = () => (saipenOn ? void sendWork("saipen set") : void turnSaipenOn());
  const offerInMenu = !saipen && !composer.showSaipenOffer;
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
      className={buttonClass}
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
          lead={
            offerInMenu ? (
              <>
                <DropdownMenuItem
                  className="text-ui-xs"
                  disabled={disabled}
                  title={offerHint}
                  onSelect={acceptOffer}
                  data-zaicode-saipen-offer=""
                >
                  {offerWord}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            ) : null
          }
          disabled={Boolean(disabled)}
          onStep={() => sendWork("cc")}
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
          modes={orderedModes}
          parallelHint={parallelHint}
          mainWorking={mainWorking}
          shiftPressed={shiftPressed}
          onMode={(mode, shiftKey) => {
            setMoreOpen(false);
            runMode(mode, shiftKey);
          }}
          onOpenState={() => openZaicodeSaipenView(workspacePath, workspaceIdentity)}
        />
        <ZaicodeSaipenSwitchMenuItems
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          sessionId={sessionId}
          withWipe={false}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );

  if (offerInMenu && !nightHuntButton) {
    // The hidden mark keeps the strip's place in this composer for the focus-bound hotkeys.
    return (
      <>
        <div ref={stripRef} hidden />
        {quietMenuSlot ? createPortal(moreMenu, quietMenuSlot) : null}
      </>
    );
  }

  if (!saipen) {
    const offerNote = fmt(
      saipenOn ? "zaicode.saipenControls.noSaipenNote" : "zaicode.saipenSwitch.offNote",
    );
    return (
      <div ref={stripRef} className={STRIP_CLASS}>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {slotBadge}
          {offerInMenu ? null : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={disabled}
              onClick={acceptOffer}
              title={offerHint}
              className={buttonClass}
            >
              {offerWord}
            </Button>
          )}
          {nightHuntButton}
          {moreMenu}
          {offerInMenu ? null : (
            <span className="min-w-0 max-w-56 truncate text-foreground-subtlest" title={offerNote}>
              {offerNote}
            </span>
          )}
        </div>
      </div>
    );
  }

  const ticketTotal =
    saipen.counts.doing + saipen.counts.todo + saipen.counts.done + saipen.counts.blocked;
  // T-41: phase / next action / blocker / next ticket are SAIPEN's projection when it answered.
  const headline = zaicodeSaipenHeadline(saipen)!;
  const chipColor = runtime?.color ?? null;
  const chipStyle: CSSProperties | undefined = chipColor
    ? {
        borderColor: chipColor,
        color: `color-mix(in srgb, ${chipColor} 70%, var(--color-foreground))`,
        background: `color-mix(in srgb, ${chipColor} 14%, transparent)`,
      }
    : undefined;

  const nextLine = (
    <ZaicodeSaipenLine
      label={fmt("zaicode.saipenLine.next")}
      text={headline.nextAction ?? "—"}
      strong
    />
  );
  const chipTitle = [
    runtime ? `${runtime.verdict.label}: ${runtime.verdict.reason}` : null,
    fmt("zaicode.saipenLine.clipboardNext", { action: headline.nextAction ?? "—" }),
    headline.nextTicket
      ? fmt("zaicode.saipenLine.clipboardThen", {
          id: headline.nextTicket.id,
          title: headline.nextTicket.title,
        })
      : null,
    saipen.lastAction
      ? fmt("zaicode.saipenLine.clipboardLast", { action: saipen.lastAction })
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  if (composer.compact) {
    // Calm pass: compact IS the quiet status line (was: a row of icon
    // squares). START is the one primary; the phase reads as plain text
    // (click: SAIPEN view); everything else is behind ⋯ More. The mode
    // squares and NEXT line prefs no longer gate a second row — they still
    // exist in stored prefs for the full strip.
    return (
      <>
        {composer.compactNext ? (
          <div className={NOTES_BAND_CLASS} data-zaicode-saipen-notes-band>
            {nextLine}
          </div>
        ) : null}
        <div ref={stripRef} className={STRIP_CLASS} data-zaicode-saipen-strip data-zaicode-compact>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {composer.showSlot ? slotBadge : null}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={sessionId ? false : disabled}
              onClick={start}
              data-zaicode-sound="saipen.start"
              data-composer-saipen-action
              aria-label={fmt(startCopy.ariaId, startCopy.ariaValues)}
              title={fmt(startCopy.titleId, startCopy.titleValues)}
              className={buttonClass}
            >
              <span data-zaicode-action-word>
                START
                {engineAccount ? (
                  <span className="ml-1 text-[var(--zaicode-highlight,var(--color-warning))]">
                    ▸{engineAccount.short}
                  </span>
                ) : null}
              </span>
              <Play data-zaicode-action-short className="size-3.5" />
            </Button>
            {composer.compactPhase ? (
              <button
                type="button"
                onClick={() => openZaicodeSaipenView(workspacePath, workspaceIdentity)}
                aria-label={fmt("zaicode.saipenCompact.openStateAria")}
                className="min-w-0 truncate border border-border px-1.5 tabular-nums text-foreground"
                style={chipStyle}
                data-zaicode-readiness={runtime?.verdict.state}
                title={chipTitle}
              >
                <span data-zaicode-phase-word>{headline.phase}</span>
                {headline.task ? <span data-zaicode-phase-task> · {headline.task}</span> : null}
                {ticketTotal > 0 ? (
                  <span className="ml-1 text-foreground-subtlest">
                    {saipen.counts.done}/{ticketTotal}
                  </span>
                ) : null}
              </button>
            ) : null}
            {headline.blocker ? (
              // Capped: an uncapped sentence would claim the whole row for itself.
              <span className="min-w-0 max-w-48 truncate text-destructive" title={headline.blocker}>
                {fmt("zaicode.saipenControls.blockerPrefix", { blocker: headline.blocker })}
              </span>
            ) : null}
            <span className="ml-auto flex shrink-0 items-center gap-1">
              {nightHuntButton}
              {moreMenu}
            </span>
          </div>
        </div>
      </>
    );
  }

  // Calm operator pass: the full strip is now the SAME quiet status line as
  // compact (START primary, phase + board as readable text, blocker/engine
  // route one short line, NEXT/THEN/LAST one quiet notes line). STEP / CLEAR
  // / modes / Director / OUTBOX / compact-toggle live behind ⋯ More — same
  // components and handlers, one click away. The parts prefs still gate
  // which lines show; they no longer add button rows.
  const showsEngineRoute = composer.showEngineRoute && Boolean(engineAccount) && !sessionId;
  const blocker = composer.showBlocker ? headline.blocker : null;
  const showsNotes = composer.showNext || composer.showThen || composer.showLast;
  return (
    <>
      <div ref={stripRef} className={STRIP_CLASS} data-zaicode-saipen-strip>
        <div className="flex min-w-0 flex-wrap items-center gap-1" data-zaicode-saipen-band>
          {composer.showSlot ? slotBadge : null}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={sessionId ? false : disabled}
            onClick={start}
            data-zaicode-sound="saipen.start"
            data-composer-saipen-action
            aria-label={fmt(startCopy.ariaId, startCopy.ariaValues)}
            title={fmt(startCopy.titleId, startCopy.titleValues)}
            className={buttonClass}
          >
            <span data-zaicode-action-word>
              START
              {engineAccount ? (
                <span className="ml-1 text-[var(--zaicode-highlight,var(--color-warning))]">
                  ▸{engineAccount.short}
                </span>
              ) : null}
            </span>
            <Play data-zaicode-action-short className="size-3.5" />
          </Button>
          {composer.showPhase ? (
            <button
              type="button"
              onClick={() => openZaicodeSaipenView(workspacePath, workspaceIdentity)}
              aria-label={fmt("zaicode.saipenCompact.openStateAria")}
              className="min-w-0 truncate border border-border px-1.5 tabular-nums text-foreground"
              style={chipStyle}
              data-zaicode-readiness={runtime?.verdict.state}
              title={[
                runtime ? `${runtime.verdict.label}: ${runtime.verdict.reason}` : null,
                runtime?.snapshot.protocol?.source === "files"
                  ? fmt("zaicode.saipenControls.projectionUnavailable")
                  : null,
                saipen.updated
                  ? fmt("zaicode.saipenControls.stateUpdated", { when: saipen.updated })
                  : null,
              ]
                .filter(Boolean)
                .join(" — ")}
            >
              <span data-zaicode-phase-word>{headline.phase}</span>
              {headline.task ? <span data-zaicode-phase-task> · {headline.task}</span> : null}
            </button>
          ) : null}
          {composer.showBoard && ticketTotal > 0 ? (
            <span
              className="shrink-0 tabular-nums text-foreground-subtlest"
              title={fmt("zaicode.saipenControls.boardTitle", {
                done: saipen.counts.done,
                doing: saipen.counts.doing,
                todo: saipen.counts.todo,
                blocked: saipen.counts.blocked,
              })}
            >
              {saipen.counts.done}/{ticketTotal}
            </span>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {nightHuntButton}
            {moreMenu}
          </span>
        </div>
      </div>
      {showsEngineRoute || blocker || showsNotes ? (
        <div className={NOTES_BAND_CLASS} data-zaicode-saipen-notes-band>
          {showsEngineRoute && engineAccount ? (
            <span
              className="min-w-0 truncate text-[var(--zaicode-highlight,var(--color-warning))]"
              data-zaicode-engine-route
            >
              {fmt("zaicode.saipenControls.engineRouteLine", {
                short: engineAccount.short,
                label: engineAccount.label,
              })}
            </span>
          ) : null}
          {blocker ? (
            <span className="min-w-0 truncate text-destructive" title={blocker}>
              {fmt("zaicode.saipenControls.blockerPrefix", { blocker })}
            </span>
          ) : null}

          {showsNotes ? (
            <div
              className="flex min-w-0 flex-col gap-0.5 text-foreground-subtlest"
              data-zaicode-saipen-notes
            >
              {composer.showNext ? nextLine : null}
              {composer.showThen && headline.nextTicket ? (
                <ZaicodeSaipenLine
                  label={fmt("zaicode.saipenLine.then")}
                  tag={headline.nextTicket.id}
                  text={headline.nextTicket.title}
                />
              ) : null}
              {composer.showLast ? (
                <ZaicodeSaipenLine
                  label={
                    saipen.lastActionTime
                      ? fmt("zaicode.saipenLine.lastWithTime", { time: saipen.lastActionTime })
                      : fmt("zaicode.saipenLine.last")
                  }
                  text={saipen.lastAction ?? "—"}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
