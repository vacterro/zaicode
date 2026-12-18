import type { ProjectId, SessionId } from "./shared.js";

export const SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION =
  "target_completion_verification" as const;
export const SESSION_ENTRY_BASH_SHELL_SELECTION = "runtime/bash_shell_selection" as const;
export const SESSION_ENTRY_MODEL_SELECTION = "runtime/model_selection" as const;
export const SESSION_ENTRY_EXECUTION_STATE = "runtime/execution_state" as const;
export const SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION =
  "runtime/user_input_auto_resolution" as const;
export const SESSION_ENTRY_WORKSPACE_CHECKPOINT = "runtime/workspace_checkpoint" as const;
export const SESSION_ENTRY_WORKSPACE_FILE_REWIND = "runtime/workspace_file_rewind" as const;
/** ZAICODE T-493: 队列授权位（autoDrain + 暂停归因）的 durable 键，按 session 隔离。 */
export const SESSION_ENTRY_QUEUE_STATE = "v4/queue_state" as const;
export const SESSION_ENTRY_FOREGROUND_TURN = "runtime/foreground_turn" as const;

export interface StoredForegroundTurn {
  sessionID: SessionId;
  turnId: string;
  inputId?: string;
  executionId?: string;
  messageId?: string;
  outcome?: "completed" | "failed" | "stopped" | "interrupted";
  operatorStopApplied?: boolean;
  /** Old usage records did not reliably distinguish operator and system cancellation. */
  legacyCancellation?: boolean;
  at: number;
}

export const SESSION_ENTRY_TYPES = [
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SESSION_ENTRY_BASH_SHELL_SELECTION,
  SESSION_ENTRY_MODEL_SELECTION,
  SESSION_ENTRY_EXECUTION_STATE,
  SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION,
  SESSION_ENTRY_WORKSPACE_CHECKPOINT,
  SESSION_ENTRY_WORKSPACE_FILE_REWIND,
] as const;

export type SessionEntryType = (typeof SESSION_ENTRY_TYPES)[number];

/**
 * ZAICODE T-493: 一个会话「暂停的队列」的 durable 事实，供冷启动种子构建未加载会话的
 * sessions-index summary。字段与投影侧 queuePause 镜像一致（无消息文本/附件）。
 */
export interface StoredSessionQueuePauseFact {
  sessionID: SessionId;
  /** T-653: the session's project, so the Host policy mirror can resolve its override. */
  projectID?: ProjectId;
  autoDrain: boolean;
  itemCount: number;
  headItemId?: string;
  pauseReason?: string;
  pauseOrigin?: string;
  pauseReasonCode?: string;
  /**
   * T-649: durable write time of the pause episode. A condition-gated cause
   * (`wait_for_condition`) uses it to start its honest recheck window; a fresh
   * failure rewrites the row and therefore the window.
   */
  pausedAt?: number;
}

export interface SessionEntryInfo {
  id: string;
  sessionID: SessionId;
  type: SessionEntryType | string;
  // session entry 既承载用户/工具活动，也承载 session-local 配置快照。
  // 配置恢复或切换只应更新 entry 自己的版本，不能把任务活动时间伪装成“刚刚”。
  touchSession?: boolean;
  time: {
    created: number;
    updated: number;
  };
  /**
   * 逻辑 payload，不等同于数据库 JSON。runtime/model_selection 的读写为公共
   * ModelSelection（无选择沿用 null）；SQLite adapter 负责 modelSelection 包装，
   * 旧平铺字段仅供一次性迁移/回滚，不能暴露给普通消费者或复制到 fork 子记录。
   */
  data: unknown;
}

export interface SessionEntryStorePort {
  saveSessionEntry?(input: SessionEntryInfo): Promise<void>;
  sessionEntries?(input: {
    sessionID: SessionId;
    type?: SessionEntryType | string;
  }): Promise<SessionEntryInfo[]>;
  /** Begin a turn, or settle only the matching outstanding turn. */
  saveForegroundTurn?(turn: StoredForegroundTurn): Promise<void>;
  recordAppliedForegroundStop?(sessionID: SessionId, executionId: string): Promise<void>;
  listForegroundTurns?(sessionIDs: readonly SessionId[]): Promise<StoredForegroundTurn[]>;
}
