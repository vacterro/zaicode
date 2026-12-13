/* oxlint-disable eslint(max-lines) -- 输入壳同时收口 Lexical 同步、拖拽和工具栏插槽，暂不拆组件。 */
// 输入展示壳：纯 props 组件、无 store/协议依赖；mention 面板通过 enableMentionPanel 透传。
import type {
  KeyboardEventHandler,
  DragEventHandler,
  FormEventHandler,
  MutableRefObject,
  ReactNode,
} from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { TID_CHAT_SEND_BUTTON } from "@zcode/shared";
import { ArrowUpIcon, Hand, XIcon } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { cn } from "@/components/lib/utils.js";
import {
  LexicalChatInput,
  type ChatComposerPasteEvent,
  type LexicalChatInputHandle,
  type LexicalSendReadiness,
} from "@/LexicalChatInput.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import {
  hasWorkspaceFileDragPayload,
  readWorkspaceFileDragPayload,
} from "@/lib/workspaceFileDrag.js";
import { appendWorkspaceFileMentionToComposer } from "@/lib/workspaceFileComposer.js";
import { usePromptEditorDragState } from "@/prompt-editor/usePromptEditorDragState.js";
import { ChatPromptActionMenu } from "@/prompt-editor/ChatPromptActionMenu.js";
import { useComposerToolbarFit } from "@/prompt-editor/useComposerToolbarFit.js";
import { useComposerDensity } from "@/prompt-editor/useComposerDensity.js";
import { ZaicodeSaipenControls } from "@/prompt-editor/ZaicodeSaipenControls.js";
import { ZaicodeComposerMenuProvider } from "@/prompt-editor/zaicodeComposerMenuEntries.js";
import { ZaicodeSubOutboxChip } from "@/zaicode/ZaicodeSubOutboxChip.js";
import { ZaicodeDirectorComposerChip } from "@/zaicode/ZaicodeDirectorComposerChip.js";
import { readZaicodeActiveEngine, readZaicodeEnginesState } from "@/zaicode/zaicodeEngines.js";
import { routeZaicodeSubscriptionPrompt } from "@/zaicode/zaicodeSubscriptionRoute.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";
import { useZaicodeRightClickPaste } from "@/prompt-editor/useZaicodeRightClickPaste.js";

function runAfterFrame(callback: () => void) {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(callback);
    return;
  }
  callback();
}

export function ChatPromptEditor({
  workspacePath,
  workspaceIdentity,
  taskId,
  skillCatalogSessionId,
  initialValue,
  syncInitialValueOnMount = true,
  placeholder,
  disabled = false,
  disabledReason,
  submitting = false,
  submitDisabled = false,
  sendReadiness,
  allowSubmitWhenEmpty = false,
  enterSubmits = true,
  submitLabel,
  cancelLabel,
  showMentionButton = false,
  showSlashButton = false,
  enableWorkspaceFileDrop = false,
  enableExternalFileDrop = false,
  isDraggingOver = false,
  dragAttachmentHint,
  topContent,
  leadingActions,
  attachmentAction,
  betweenCancelAndSubmitAction,
  submitControl,
  primaryAction,
  inputTestId,
  submitTestId,
  cancelTestId,
  inputApiRef,
  onModeSwitchContainerChange,
  triggerPanelContainer,
  promptHistory,
  onEmptyArrowUp,
  onSubmitBlocked,
  className,
  shellClassName,
  compactPlaceholder = false,
  onChange,
  onSubmit,
  onModifiedSubmit,
  onCancel,
  onFocus,
  onWhiteboardMentionSelected,
  onPaste,
  onDragOver,
  onDragLeave,
  onDrop,
  excludedSlashCommandNames,
  appSlashCommands,
  enableMentionPanel,
  showSaipenControls = false,
  onDirectCommand,
  queueCount,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  /** 仅供 Composer Skill catalog；可为草稿的 prewarm Session。 */
  skillCatalogSessionId?: string | null;
  initialValue?: string;
  syncInitialValueOnMount?: boolean;
  placeholder?: string;
  disabled?: boolean;
  disabledReason?: string;
  submitting?: boolean;
  submitDisabled?: boolean;
  sendReadiness?: LexicalSendReadiness;
  allowSubmitWhenEmpty?: boolean;
  enterSubmits?: boolean;
  submitLabel: string;
  cancelLabel?: string;
  showMentionButton?: boolean;
  showSlashButton?: boolean;
  enableWorkspaceFileDrop?: boolean;
  enableExternalFileDrop?: boolean;
  isDraggingOver?: boolean;
  dragAttachmentHint?: string;
  topContent?: ReactNode;
  leadingActions?: ReactNode;
  attachmentAction?: {
    label: string;
    onSelect: () => void;
    testId?: string;
    menuItemTestId?: string;
  };
  /** 行内编辑专用：固定插在取消与主提交之间的第二动作。 */
  betweenCancelAndSubmitAction?: ReactNode;
  submitControl?: ReactNode;
  /**
   * T-298: the primary Stop/Send action. Rendered as the trailing cluster's
   * last child with an auto left margin, so it stays pinned to the rightmost
   * stable composer position while the controls before it appear, disappear,
   * grow or shrink (and wrap first when the row runs out of room).
   */
  primaryAction?: ReactNode;
  inputTestId?: string;
  submitTestId?: string;
  cancelTestId?: string;
  inputApiRef?: MutableRefObject<LexicalChatInputHandle | null>;
  onModeSwitchContainerChange?: (container: HTMLSpanElement | null) => void;
  triggerPanelContainer?: HTMLElement | null;
  promptHistory?: readonly string[];
  /** Empty-composer ArrowUp: pull the newest editable queued message back; true = handled. */
  onEmptyArrowUp?: () => boolean;
  /** Enter means Send but submission is blocked: report the exact blocker. */
  onSubmitBlocked?: (reason: string) => void;
  className?: string;
  shellClassName?: string;
  compactPlaceholder?: boolean;
  onChange?: (value: string) => void;
  // 适配：返回 false 表示业务层拒绝/延迟本次提交，Lexical 不自行 reset（草稿保留）。
  onSubmit: (value: string) => boolean | void;
  onModifiedSubmit?: (value: string) => boolean | void;
  onCancel?: () => void;
  onFocus?: () => void;
  onWhiteboardMentionSelected?: (boardId: string) => void | Promise<void>;
  onPaste?: (event: ChatComposerPasteEvent) => void;
  onDragOver?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
  onDrop?: DragEventHandler<HTMLDivElement>;
  excludedSlashCommandNames?: readonly string[];
  /** App 层本地斜杠命令（透传 LexicalChatInput）。 */
  appSlashCommands?: readonly AppSlashCommand[];
  /** mention 面板开关（透传 LexicalChatInput）。 */
  enableMentionPanel?: boolean;
  showSaipenControls?: boolean;
  onDirectCommand?: (command: string) => Promise<boolean | void> | boolean | void;
  queueCount?: number;
}) {
  const { intl } = useZCodeIntl();
  const toolbarRef = useComposerToolbarFit();
  // T-414: one owner for the row budget of the WHOLE control surface (strip +
  // toolbar). It writes density attributes here; the CSS states what each level
  // shortens. The fit ladder above keeps its own axis (overflow inside one row).
  const densityRef = useComposerDensity();
  const internalInputApiRef = useRef<LexicalChatInputHandle | null>(null);
  const resolvedInputApiRef = inputApiRef ?? internalInputApiRef;
  const [internalTriggerPanelContainer, setInternalTriggerPanelContainer] =
    useState<HTMLDivElement | null>(null);
  const resolvedTriggerPanelContainer = triggerPanelContainer ?? internalTriggerPanelContainer;
  const latestTextRef = useRef(initialValue ?? "");
  const [hasEditorText, setHasEditorText] = useState(Boolean(initialValue?.trim()));
  const hasSyncedInitialValueRef = useRef(false);
  const {
    externalFileDragging,
    internalDragging,
    setExternalFileDragging,
    setInternalDragging,
    setWorkspaceFileDragging,
    workspaceFileDragging,
  } = usePromptEditorDragState({
    enableExternalFileDrop,
    enableWorkspaceFileDrop,
  });
  const actionMenuTitle = intl.formatMessage({
    id: "chat.composer.actionMenu",
  });
  const workspaceFileDragHint = intl.formatMessage({
    id: "chat.composer.workspaceFileDragHint",
  });
  const hasActionMenu = Boolean(attachmentAction) || showMentionButton || showSlashButton;

  useEffect(() => {
    if (!syncInitialValueOnMount) {
      return;
    }
    if (initialValue === undefined) {
      return;
    }
    if (hasSyncedInitialValueRef.current) {
      return;
    }
    hasSyncedInitialValueRef.current = true;

    latestTextRef.current = initialValue;
    runAfterFrame(() => {
      // task 草稿恢复时外层 input state 已经更新，但 Lexical 内部文本不会自动跟随 props。
      // 同时普通打字也会更新 input prop，必须先比较当前编辑器文本，避免每个字符都程序化重写编辑器。
      if (resolvedInputApiRef.current?.getMarkdown() === initialValue) {
        return;
      }
      resolvedInputApiRef.current?.setText(initialValue);
    });
  }, [initialValue, resolvedInputApiRef, syncInitialValueOnMount]);

  const handleTextChange = useCallback(
    (value: string) => {
      latestTextRef.current = value;
      setHasEditorText(Boolean(value.trim()));
      onChange?.(value);
    },
    [onChange],
  );

  /**
   * ZAICODE: with a subscription engine picked on the sidebar, a NEW prompt
   * (draft, not a slash command) goes to that subscription's CLI as a worker
   * instead of an in-app session. Existing sessions keep talking to their own
   * model; subscription accounts as in-app models are in the model menu.
   */
  // T-632: the tight message box is its OWN pref (default ON). It used to
  // require the broader "compact" master flag, which defaults OFF, so the
  // declared compactShell default never applied and the ZAICODE composer always
  // paid the p-3 / gap-3 shell.
  const zaicodeCompactShell = useZaicodeComposerPrefs((state) => state.compactShell);
  const zaicodeTightShell = showSaipenControls && zaicodeCompactShell;
  const routeToSubscriptionEngine = useCallback(
    (value: string): boolean => {
      if (!showSaipenControls || taskId || !workspacePath) return false;
      const prompt = value.trim();
      if (!prompt || prompt.startsWith("/")) return false;
      const activeId = readZaicodeActiveEngine();
      const account = activeId
        ? readZaicodeEnginesState().accounts.find((item) => item.id === activeId)
        : null;
      if (!account) return false;
      routeZaicodeSubscriptionPrompt(account, workspacePath, prompt);
      resolvedInputApiRef.current?.setText("");
      return true;
    },
    [resolvedInputApiRef, showSaipenControls, taskId, workspacePath],
  );

  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    (event) => {
      event.preventDefault();
      const value = resolvedInputApiRef.current?.getMarkdown() ?? latestTextRef.current;
      if (routeToSubscriptionEngine(value)) return;
      onSubmit(value);
    },
    [onSubmit, resolvedInputApiRef, routeToSubscriptionEngine],
  );

  // SRC-112: the one way the SAIPEN strip and the SubSaipen OUTBOX send a
  // command into this composer. A draft the person is already typing into is
  // never overwritten.
  const sendProjectCommand = useCallback(
    (command: string) => {
      if (resolvedInputApiRef.current?.getMarkdown().trim()) return false;
      resolvedInputApiRef.current?.setText(command);
      runAfterFrame(() => onSubmit(command));
      return true;
    },
    [onSubmit, resolvedInputApiRef],
  );

  // T-412: the direct-command path is asynchronous. The promise IS the
  // acknowledgement; reporting "sent" before it settled told the operator a
  // command was accepted while the host could still refuse it.
  const handleProjectCommand = useCallback(
    (command: string): boolean | void | Promise<boolean | void> => {
      if (onDirectCommand) return onDirectCommand(command);
      return sendProjectCommand(command);
    },
    [onDirectCommand, sendProjectCommand],
  );

  const handleKeyDown: KeyboardEventHandler<HTMLFormElement> = useCallback(
    (event) => {
      if (event.key !== "Escape" || !onCancel || submitting) {
        return;
      }

      // Dialog 通过 React Portal 挂载时，Esc 关闭弹窗的事件仍会沿组件树
      // 冒泡到行内编辑 form；弹窗已消费这次交互，不能再把消息编辑一并取消。
      if (
        event.defaultPrevented ||
        (event.target instanceof Element && event.target.closest('[role="dialog"]'))
      ) {
        return;
      }

      // 交互说明：用户消息 edit 是临时编辑态，Esc 应等价于点击取消，方便键盘流快速退出。
      event.preventDefault();
      onCancel();
    },
    [onCancel, submitting],
  );

  const handleEditorSubmit = useCallback(
    // 适配：透传业务层返回值（false = 不 reset 编辑器，草稿保留），
    // 吞掉返回值会让 Enter 路径总是清空。
    (value: string) => (routeToSubscriptionEngine(value) ? undefined : onSubmit(value)),
    [onSubmit, routeToSubscriptionEngine],
  );

  const handleDragOver: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const hasWorkspaceFilePayload =
        enableWorkspaceFileDrop && hasWorkspaceFileDragPayload(event.dataTransfer);
      if (hasWorkspaceFilePayload) {
        // 浏览器在 dragover 阶段通常只暴露 dataTransfer.types，不保证能读到 getData 内容。
        // 之前用完整 payload 判断，导致编辑输入框 drop 可用但 hover 状态不亮。
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setWorkspaceFileDragging(true);
        setInternalDragging(true);
        return;
      }
      if (enableExternalFileDrop && Array.from(event.dataTransfer.types).includes("Files")) {
        setExternalFileDragging(true);
      }

      onDragOver?.(event);
    },
    [enableExternalFileDrop, enableWorkspaceFileDrop, onDragOver],
  );

  const handleDragLeave: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const nextTarget = event.relatedTarget;
      if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
        return;
      }

      setInternalDragging(false);
      onDragLeave?.(event);
    },
    [onDragLeave],
  );

  const handleDrop: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const workspaceFilePayload = enableWorkspaceFileDrop
        ? readWorkspaceFileDragPayload(event.dataTransfer)
        : null;
      if (workspaceFilePayload) {
        // file tree 拖拽不是系统文件，不能走附件分支；
        // 这里统一转换成和 @ 文件一致的 mention，避免 contenteditable 插入纯文本。
        event.preventDefault();
        // 用户消息编辑器嵌套在 ChatView drop target 内；消费后必须停止冒泡，
        // 否则同一条 mention 还会被底部主输入框再次接收。
        event.stopPropagation();
        setInternalDragging(false);
        setWorkspaceFileDragging(false);
        const currentMarkdown = resolvedInputApiRef.current?.getMarkdown() ?? latestTextRef.current;
        appendWorkspaceFileMentionToComposer({
          inputApiRef: resolvedInputApiRef,
          currentMarkdown,
          payload: workspaceFilePayload,
          workspacePath,
          workspaceIdentity,
          onTextChange: handleTextChange,
        });
        return;
      }

      setInternalDragging(false);
      setWorkspaceFileDragging(false);
      setExternalFileDragging(false);
      onDrop?.(event);
    },
    [
      enableWorkspaceFileDrop,
      handleTextChange,
      onDrop,
      resolvedInputApiRef,
      workspaceIdentity,
      workspacePath,
    ],
  );

  // file tree 拖进编辑框时走的是 mention 插入，不是附件上传。
  // 这里单独使用 workspace file 文案，并从拖拽开始事件就点亮可投放状态，避免必须 over 到输入框才有反馈。
  const [quietMenuSlot, setQuietMenuSlot] = useState<HTMLElement | null>(null);
  const onRightClickPaste = useZaicodeRightClickPaste(
    resolvedInputApiRef,
    Boolean(showSaipenControls) && !disabled,
  );
  const isWorkspaceFileDropActive = workspaceFileDragging || internalDragging;
  const isExternalFileDropActive = externalFileDragging || isDraggingOver;
  const draggingOverlayHint = isWorkspaceFileDropActive
    ? workspaceFileDragHint
    : isExternalFileDropActive
      ? dragAttachmentHint
      : undefined;

  return (
    <ZaicodeComposerMenuProvider>
      <form onSubmit={handleSubmit} onKeyDown={handleKeyDown} className={cn("relative", className)}>
        {triggerPanelContainer ? null : (
          <div
            ref={setInternalTriggerPanelContainer}
            className="absolute inset-x-0 bottom-full z-20"
          />
        )}
        <div
          ref={densityRef}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onContextMenu={onRightClickPaste}
          className={cn(
            "relative flex flex-col gap-3 overflow-hidden rounded-2xl border border-input-border bg-input p-3 transition-colors hover:border-input-border-hover focus-within:!border-input-border-focused focus-within:bg-input-focused",
            (isWorkspaceFileDropActive || isExternalFileDropActive) &&
              "border-brand bg-input-focused ring-1 ring-brand/30",
            shellClassName,
            // ZAICODE (SRC-038): the compact message box also takes less padding.
            zaicodeTightShell && "gap-1.5 p-2",
          )}
        >
          {draggingOverlayHint ? (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-accent/55 backdrop-blur-sm">
              <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
                <Hand className="size-4 text-foreground" />
                <span>{draggingOverlayHint}</span>
              </div>
            </div>
          ) : null}

          {topContent}
          <LexicalChatInput
            placeholder={placeholder}
            disabled={disabled}
            submitDisabled={submitDisabled}
            sendReadiness={sendReadiness}
            allowSubmitWhenEmpty={allowSubmitWhenEmpty}
            enterSubmits={enterSubmits}
            onSubmit={handleEditorSubmit}
            onModifiedSubmit={onModifiedSubmit}
            onChange={handleTextChange}
            onFocus={onFocus}
            triggerPanelContainer={resolvedTriggerPanelContainer}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            taskId={taskId}
            skillCatalogSessionId={skillCatalogSessionId}
            inputTestId={inputTestId}
            editorApiRef={resolvedInputApiRef}
            promptHistory={promptHistory}
            onEmptyArrowUp={onEmptyArrowUp}
            onSubmitBlocked={onSubmitBlocked}
            compactPlaceholder={compactPlaceholder}
            onWhiteboardMentionSelected={onWhiteboardMentionSelected}
            onPaste={onPaste}
            excludedSlashCommandNames={excludedSlashCommandNames}
            appSlashCommands={appSlashCommands}
            enableMentionPanel={enableMentionPanel}
          />
          {/* T-826: one wrapping row for the SAIPEN strip and the toolbar. They used to be two
            stacked bands, so a half-empty strip line sat above a half-empty toolbar line at
            every width. useComposerToolbarFit publishes the width the toolbar needs on one
            line (--composer-row-basis); when both fit side by side they share the line. */}
          <div
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5"
            data-zaicode-composer-bands
          >
            {/* T-133: the strip speaks about "this project"; a draft with no project picked has none to init or start. */}
            {showSaipenControls && workspacePath.trim() ? (
              <>
                <ZaicodeSaipenControls
                  workspacePath={workspacePath}
                  workspaceIdentity={workspaceIdentity}
                  sessionId={taskId}
                  disabled={
                    disabled ||
                    (onDirectCommand ? false : submitDisabled || submitting || hasEditorText)
                  }
                  onCommand={handleProjectCommand}
                  onDirectCommand={onDirectCommand}
                  queueCount={queueCount}
                  quietMenuSlot={quietMenuSlot}
                  // OUTBOX 跟随 SAIPEN 动作排列，不能在发送工具栏中独占一条空白行。
                  endActions={
                    <>
                      <ZaicodeDirectorComposerChip
                        workspacePath={workspacePath}
                        workspaceIdentity={workspaceIdentity}
                        sessionId={taskId}
                        disabled={
                          disabled ||
                          (onDirectCommand ? false : submitDisabled || submitting || hasEditorText)
                        }
                      />
                      <ZaicodeSubOutboxChip
                        workspacePath={workspacePath}
                        workspaceIdentity={workspaceIdentity}
                        disabled={
                          disabled ||
                          (onDirectCommand ? false : submitDisabled || submitting || hasEditorText)
                        }
                        onCommand={handleProjectCommand}
                      />
                    </>
                  }
                />
              </>
            ) : null}
            <div
              ref={toolbarRef}
              // T-632: centered, not bottom-aligned. `items-end` + gap-3 bottom-aligned
              // every wrapped line and spread the model row and the send apart; the row
              // still wraps (T-225 last resort) but the lines now read as one block.
              className={cn(
                "group/toolbar flex min-w-0 grow basis-[var(--composer-row-basis,100%)] flex-wrap items-center gap-2",
                zaicodeTightShell && "gap-1.5",
              )}
              data-zaicode-composer-toolbar={showSaipenControls || undefined}
            >
              {/* SRC-161:REQ-008 (T-240): no flex-1 here. The leading cluster is the
              first wrap candidate, and when everything inside it has collapsed the
              attachment `+` is all that is left: growing that cluster made the wrap
              a full-width blank strip with the `+` at its left edge. Hugging its
              content keeps the free space where it belongs — the trailing cluster
              already claims it with ml-auto. */}
              <div className="flex min-w-0 items-center" data-composer-leading-actions>
                {/* SRC-151:R002 — 内容可换行而不是撑出容器压到右侧按钮上：阶梯用尽仍
                放不下时，宁可把控件排到第二行，也不让两组按钮重叠。 */}
                <div
                  className="flex min-w-0 flex-wrap items-center gap-1"
                  data-composer-leading-content
                >
                  {hasActionMenu ? (
                    <ChatPromptActionMenu
                      actionMenuTitle={actionMenuTitle}
                      excludedSlashCommandNames={excludedSlashCommandNames}
                      attachmentAction={attachmentAction}
                      disabled={disabled}
                      disabledReason={disabledReason}
                      inputApiRef={resolvedInputApiRef}
                      workspacePath={workspacePath}
                      workspaceIdentity={workspaceIdentity}
                      sessionId={taskId}
                      container={resolvedTriggerPanelContainer}
                      showPlugins={enableMentionPanel !== false}
                    />
                  ) : null}
                  {/* 权限/模式选择曾作为 leadingActions 先于动作菜单渲染，导致常驻顺序与产品规范相反。*/}
                  {leadingActions}
                  {showSaipenControls ? (
                    <span
                      ref={setQuietMenuSlot}
                      className="flex shrink-0 items-center empty:hidden"
                    />
                  ) : null}
                  {onModeSwitchContainerChange ? (
                    <span
                      ref={onModeSwitchContainerChange}
                      className="flex shrink-0 items-center"
                    />
                  ) : null}
                </div>
              </div>
              {/* SRC-162: the trailing cluster takes the rest of the line (flex-1, basis 0) and
              wraps its own buttons right-aligned. As one shrink-0 block it jumped to a new line
              whole whenever it did not fit, which left the attachment `+` alone on a blank
              full-width row above it. */}
              <div
                className="ml-auto flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1.5"
                data-composer-trailing-actions
              >
                {onCancel && cancelLabel ? (
                  <ControlHintTooltip title={cancelLabel} shortcut="Esc">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-lg"
                      onClick={onCancel}
                      disabled={submitting}
                      data-testid={cancelTestId}
                      aria-label={cancelLabel}
                    >
                      <XIcon className="size-4" />
                      <span className="sr-only">{cancelLabel}</span>
                    </Button>
                  </ControlHintTooltip>
                ) : null}
                {betweenCancelAndSubmitAction}
                {submitControl ?? (
                  <ControlHintTooltip
                    title={submitLabel}
                    shortcut={enterSubmits ? "Enter" : undefined}
                  >
                    <Button
                      type="submit"
                      size="icon-md"
                      disabled={submitDisabled}
                      data-testid={submitTestId ?? TID_CHAT_SEND_BUTTON}
                      aria-label={submitLabel}
                      className="gap-1 rounded-lg bg-brand text-ui-base text-foreground-inverse hover:bg-brand/80"
                    >
                      {submitting ? (
                        <Spinner className="size-4" />
                      ) : (
                        <ArrowUpIcon className="size-4" />
                      )}
                      <span className="sr-only">{submitLabel}</span>
                    </Button>
                  </ControlHintTooltip>
                )}
                {primaryAction ? (
                  // T-632: with the model cluster on this row (submitControl), the send
                  // sits right next to it. The old unconditional ml-auto pushed it to the
                  // cluster's far edge and left a dead gap whenever the row had width.
                  <div className={cn("flex shrink-0 items-center", !submitControl && "ml-auto")}>
                    {primaryAction}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </form>
    </ZaicodeComposerMenuProvider>
  );
}
