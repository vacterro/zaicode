/** T-619: Separated 3-mode Operator Interaction panel for Director Live Console. */

import type {
  ZCodeSessionInfo,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeDirectorChatResult,
} from "@zcode/shared";
import type {
  DirectorInstructionReceipt,
  DirectorStatusAnswer,
} from "./zaicodeDirectorInstruction.js";
import type { DirectorLiveLane } from "./zaicodeDirectorLiveProjection.js";

export function DirectorInteractPanel({
  lanes,
  campaigns,
  hasAgentService,
  hasDirectorChat,
  statusQuestion,
  statusAnswer,
  onStatusQuestionChange,
  onAskStatus,
  chatCampaignId,
  chatQuestion,
  chatBusy,
  chatResult,
  chatError,
  chatAllowActions = true,
  onChatAllowActionsChange,
  onChatCampaignChange,
  onChatQuestionChange,
  onSendChat,
  onQuickPrompt,
  onRunSupervisoryStep,
  stepBusy = false,
  instructionWorkspace,
  instructionSessionId,
  instructionText,
  sessionChoices,
  instructionReceipt,
  instructionError,
  onInstructionWorkspaceChange,
  onInstructionSessionChange,
  onInstructionTextChange,
  onSubmitInstruction,
}: {
  lanes: readonly DirectorLiveLane[];
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
  hasAgentService: boolean;
  hasDirectorChat: boolean;
  statusQuestion: string;
  statusAnswer: DirectorStatusAnswer | null;
  onStatusQuestionChange: (text: string) => void;
  onAskStatus: () => void;
  chatCampaignId: string;
  chatQuestion: string;
  chatBusy: boolean;
  chatResult: ZaicodeDirectorChatResult | null;
  chatError: string | null;
  chatAllowActions?: boolean;
  onChatAllowActionsChange?: (allow: boolean) => void;
  onChatCampaignChange: (id: string) => void;
  onChatQuestionChange: (text: string) => void;
  onSendChat: () => void;
  onQuickPrompt?: (prompt: string) => void;
  onRunSupervisoryStep?: () => void;
  stepBusy?: boolean;
  instructionWorkspace: string;
  instructionSessionId: string;
  instructionText: string;
  sessionChoices: readonly ZCodeSessionInfo[];
  instructionReceipt: DirectorInstructionReceipt | null;
  instructionError: string | null;
  onInstructionWorkspaceChange: (path: string) => void;
  onInstructionSessionChange: (id: string) => void;
  onInstructionTextChange: (text: string) => void;
  onSubmitInstruction: () => void;
}) {
  const workspaceOptions = [
    ...new Map(lanes.map((lane) => [lane.workspacePath, lane.projectName])).entries(),
  ];
  const directorCampaigns = campaigns.filter((c) => c.directorConfig);
  const selectedChatCampaign =
    directorCampaigns.find((c) => c.autopilotId === chatCampaignId) ?? null;
  const chatThread = (selectedChatCampaign?.directorEvents ?? [])
    .filter((ev) => ev.key?.startsWith(`director-chat|${chatCampaignId}|`))
    .slice(-12)
    .map((ev) => {
      const prompt =
        ev.evidence?.find((l) => l.startsWith("directorChatPrompt "))?.slice("directorChatPrompt ".length) ?? "";
      const reply =
        ev.evidence?.find((l) => l.startsWith("directorChatReply "))?.slice("directorChatReply ".length) ?? null;
      const err =
        ev.evidence?.find((l) => l.startsWith("directorChatError "))?.slice("directorChatError ".length) ?? null;
      const actions = (ev.evidence ?? [])
        .filter((l) => l.startsWith("directorChatAction "))
        .map((l) => l.slice("directorChatAction ".length));
      return { id: ev.id, at: ev.at, model: ev.modelIdentity, prompt, reply, err, actions };
    });

  return (
    <div className="grid gap-3" data-testid="director-live-instructions">
      <section className="border border-border bg-surface p-2" data-testid="director-status-qa">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-ui-sm font-medium">A. READ-ONLY STATUS QUESTION</h2>
          <span className="border border-border bg-background px-1.5 py-0.5 text-[11px] font-mono">
            SYSTEM_READ_ONLY_EVIDENCE · 0 model calls
          </span>
        </div>
        <div className="flex flex-wrap gap-1">
          <input
            type="text"
            className="min-w-[220px] flex-1 border border-border bg-background px-2 py-1 text-ui-xs"
            value={statusQuestion}
            onChange={(event) => onStatusQuestionChange(event.target.value)}
            placeholder="e.g. What is running right now? Which project is blocked?"
            data-testid="director-status-question-input"
          />
          <button
            type="button"
            className="border border-border bg-background px-3 py-1 text-ui-xs"
            onClick={onAskStatus}
            disabled={!statusQuestion.trim()}
            data-testid="director-status-question-submit"
          >
            Inspect Snapshot
          </button>
        </div>
        {statusAnswer ? (
          <div className="mt-2 border border-border bg-background p-2 text-ui-xs" data-testid="director-status-answer">
            <div className="font-mono text-[11px] text-[#f0c040]">{statusAnswer.source} · 0 model calls</div>
            <p className="mt-1 whitespace-pre-wrap break-words">{statusAnswer.answer}</p>
            {statusAnswer.evidenceLines.length > 0 ? (
              <ul className="mt-1 grid gap-0.5 text-foreground-subtlest">
                {statusAnswer.evidenceLines.slice(0, 8).map((line, i) => (
                  <li key={i} className="break-words">{line}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="border border-border bg-surface p-2" data-testid="director-model-chat">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-ui-sm font-medium">B. TALK TO &amp; COMMAND AI DIRECTOR</h2>
          <span className="border border-[#a06a20] bg-[#2b2111] px-1.5 py-0.5 text-[11px] font-mono text-[#f0c040]">
            HOST DIRECTOR MODEL ROUTE · 1 budget call
          </span>
        </div>
        <label className="block text-ui-xs">
          Director campaign
          <select
            className="mt-1 w-full border border-border bg-background p-1"
            value={chatCampaignId}
            onChange={(event) => onChatCampaignChange(event.target.value)}
            data-testid="director-chat-campaign"
          >
            <option value="">Select a Director campaign…</option>
            {directorCampaigns.map((c) => (
              <option key={c.autopilotId} value={c.autopilotId}>
                {c.autopilotId} · {c.state} · {c.directorConfig?.modelId ?? "default"}
              </option>
            ))}
          </select>
        </label>
        <div className="mt-2 flex flex-wrap items-center gap-1 text-ui-xs">
          {onQuickPrompt ? (
            <>
              <button
                type="button"
                className="border border-border bg-background px-2 py-0.5"
                disabled={!hasDirectorChat || !chatCampaignId || chatBusy}
                onClick={() => onQuickPrompt("Give a concise status report across all watched projects: current state, active executors, open findings, blockers, and next supervisory steps.")}
                data-testid="director-chat-quick-report"
              >
                Status Report
              </button>
              <button
                type="button"
                className="border border-border bg-background px-2 py-0.5"
                disabled={!hasDirectorChat || !chatCampaignId || chatBusy}
                onClick={() => onQuickPrompt("Which projects are blocked or stalled right now, why, and what corrective action should we take next?")}
                data-testid="director-chat-quick-blockers"
              >
                Check Blockers
              </button>
            </>
          ) : null}
          {onRunSupervisoryStep ? (
            <button
              type="button"
              className="border border-[#a06a20] bg-[#2b2111] px-2 py-0.5 text-[#f0c040]"
              disabled={!chatCampaignId || stepBusy}
              onClick={onRunSupervisoryStep}
              data-testid="director-run-supervisory-step"
            >
              {stepBusy ? "Supervising…" : "Run Director Tick"}
            </button>
          ) : null}
          {onChatAllowActionsChange ? (
            <label className="ml-auto flex items-center gap-1 text-[11px] text-foreground-subtlest">
              <input
                type="checkbox"
                checked={chatAllowActions}
                onChange={(event) => onChatAllowActionsChange(event.target.checked)}
                data-testid="director-chat-allow-actions"
              />
              <span>Allow Director to execute validated commands</span>
            </label>
          ) : null}
        </div>
        {chatThread.length > 0 ? (
          <div className="mt-2 grid max-h-64 gap-2 overflow-y-auto border border-border bg-background p-2 text-ui-xs" data-testid="director-chat-thread">
            {chatThread.map((item) => (
              <div key={item.id} className="grid gap-1 border-b border-border pb-2 last:border-b-0 last:pb-0">
                <div className="text-foreground-subtlest">
                  <span className="font-mono text-[11px]">OPERATOR</span> · {item.at}
                </div>
                <p className="whitespace-pre-wrap break-words">{item.prompt}</p>
                <div className="font-mono text-[11px] text-[#f0c040]">
                  DIRECTOR ({item.model ?? "model"})
                </div>
                <p className="whitespace-pre-wrap break-words">
                  {item.err ? `Failed: ${item.err}` : (item.reply ?? "")}
                </p>
                {item.actions.length > 0 ? (
                  <ul className="grid gap-0.5 border-l-2 border-[#a06a20] pl-2 font-mono text-[11px] text-foreground-subtlest">
                    {item.actions.map((act, idx) => (
                      <li key={idx} className="break-words">{act}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        <textarea
          className="mt-2 w-full border border-border bg-background p-2 text-ui-xs"
          rows={3}
          value={chatQuestion}
          onChange={(event) => onChatQuestionChange(event.target.value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !chatBusy && hasDirectorChat && chatCampaignId && chatQuestion.trim()) {
              event.preventDefault();
              onSendChat();
            }
          }}
          placeholder="Ask the Director how projects are doing, request a report, or tell it to instruct an executor / re-audit / update goals (Ctrl+Enter to send)…"
          data-testid="director-chat-input"
        />
        <button
          type="button"
          className="mt-2 border border-[#a06a20] bg-[#2b2111] px-3 py-1 text-ui-xs text-[#f0c040]"
          onClick={onSendChat}
          disabled={!hasDirectorChat || !chatCampaignId || !chatQuestion.trim() || chatBusy}
          data-testid="director-chat-send"
        >
          {chatBusy ? "Waiting for Director model…" : "Send to Director"}
        </button>
        {chatError ? <p className="mt-2 text-ui-xs text-destructive" data-testid="director-chat-error">{chatError}</p> : null}
        {chatResult ? (
          <div className="mt-2 border border-border bg-background p-2 text-ui-xs" data-testid="director-chat-result">
            <div className="font-mono text-[11px] text-[#f0c040]">
              model={chatResult.modelIdentity ?? "unknown"}
              {chatResult.budgetRemaining !== null ? ` · remaining=${chatResult.budgetRemaining}` : ""}
              {chatResult.persistedEventId ? ` · event=${chatResult.persistedEventId}` : ""}
            </div>
            <p className="mt-1 whitespace-pre-wrap break-words">
              {chatResult.ok ? (chatResult.text ?? "") : `Failed: ${chatResult.error ?? "unknown"}`}
            </p>
            {chatResult.executedActions && chatResult.executedActions.length > 0 ? (
              <ul className="mt-2 grid gap-1 border-t border-border pt-1 font-mono text-[11px]" data-testid="director-chat-actions">
                {chatResult.executedActions.map((act, idx) => (
                  <li key={idx} className={act.accepted ? "text-[#f0c040]" : "text-destructive"}>
                    {act.accepted ? "EXECUTED" : "REFUSED"} · {act.kind}
                    {act.workspaceKey ? ` (${act.workspaceKey})` : ""} · {act.reason}
                    {act.commandId ? ` · cmd=${act.commandId}` : ""}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="border border-border bg-surface p-2" data-testid="director-executor-instruction">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-ui-sm font-medium">C. SEND INSTRUCTION TO EXECUTOR SESSION</h2>
          <span className="border border-border bg-background px-1.5 py-0.5 text-[11px] font-mono">
            OPERATOR_INGRESS · sendText
          </span>
        </div>
        {workspaceOptions.length === 0 ? (
          <p className="text-ui-xs text-foreground-subtlest">No workspace with a Director campaign to target.</p>
        ) : (
          <label className="block text-ui-xs">
            Target project
            <select
              className="mt-1 w-full border border-border bg-background p-1"
              value={instructionWorkspace}
              onChange={(event) => onInstructionWorkspaceChange(event.target.value)}
              data-testid="director-instruction-workspace"
            >
              <option value="">Select a real workspace…</option>
              {workspaceOptions.map(([path, name]) => (
                <option key={path} value={path}>{name}</option>
              ))}
            </select>
          </label>
        )}
        <label className="mt-2 block text-ui-xs">
          Target executor session
          <select
            className="mt-1 w-full border border-border bg-background p-1"
            value={instructionSessionId}
            onChange={(event) => onInstructionSessionChange(event.target.value)}
            disabled={!instructionWorkspace}
            data-testid="director-instruction-session"
          >
            <option value="">Select a session…</option>
            {sessionChoices.map((choice) => (
              <option key={choice.sessionId} value={choice.sessionId}>
                {choice.title || choice.sessionId} · {choice.status}
              </option>
            ))}
          </select>
        </label>
        <textarea
          className="mt-2 w-full border border-border bg-background p-2 text-ui-xs"
          rows={3}
          value={instructionText}
          onChange={(event) => onInstructionTextChange(event.target.value)}
          placeholder="Send an explicit operator instruction directly to the selected executor session…"
          data-testid="director-instruction-text"
        />
        <button
          type="button"
          className="mt-2 border border-[#a06a20] bg-[#2b2111] px-3 py-1 text-ui-xs text-[#f0c040]"
          onClick={onSubmitInstruction}
          disabled={!hasAgentService || !instructionSessionId || !instructionText.trim()}
          data-testid="director-instruction-send"
        >
          Send to Executor Session via Host
        </button>
        {!hasAgentService ? (
          <p className="mt-2 text-ui-xs text-foreground-subtlest">Host service unavailable; nothing was sent.</p>
        ) : null}
        {instructionError ? (
          <p className="mt-2 text-ui-xs text-destructive" data-testid="director-instruction-error">{instructionError}</p>
        ) : null}
        {instructionReceipt ? (
          <p className="mt-2 text-ui-xs" data-testid="director-instruction-receipt">
            Host ACK: {instructionReceipt.status} · command {instructionReceipt.commandId}
            {" · "}delivery {instructionReceipt.deliveryStatus}
            {instructionReceipt.reasonCode ? ` · ${instructionReceipt.reasonCode}` : ""}
          </p>
        ) : null}
      </section>
    </div>
  );
}
