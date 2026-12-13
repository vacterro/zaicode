import { parseZaicodeNightHunt } from "@/zaicode/zaicodeNightHunt.js";

export type V4VisibleSlashCommand =
  | {
      /** T-828: `/nighthunt [stages] [focus]`; the prompts are zaicodeNightHuntTexts(). */
      kind: "nightHunt";
      count: number;
      focus: string;
      displayText: string;
    }
  | {
      kind: "compact";
      displayText: string;
    }
  | {
      kind: "loop";
      count: number;
      text: string;
      displayText: string;
    }
  | {
      kind: "invalidLoop";
      reason: LoopParseErrorReason;
      displayText: string;
    }
  | {
      kind: "planShortcut";
      task: string;
      displayText: string;
    }
  | {
      kind: "unsupportedPlanShortcut";
      task: string;
      displayText: string;
    }
  | {
      kind: "sendGoalCommand";
      objective: string;
      displayText: string;
    }
  | {
      kind: "resumeGoal";
      displayText: string;
    }
  | {
      kind: "emptyGoal";
      displayText: string;
    }
  | {
      kind: "unsupportedGoal";
      action: string;
      displayText: string;
    };

interface V4VisibleSlashCommandParseOptions {
  contextAttachmentCount?: number;
}

interface SelectionSideSlashCommand {
  command: "side" | "btw";
  text: string;
  displayText: string;
}

interface SelectionSideSlashCommandParseOptions {
  contextAttachmentCount?: number;
  /** CLI catalog 中已经注册的同名命令；同名 CLI 命令优先，不由 App 消费。 */
  enabledCommandNames?: readonly string[];
}

const GOAL_COMMAND_RE = /^\/(?:goal|target)(?:\s|$)/i;

/** `/loop` 上限：一次提交最多展开为多少条排队消息。 */
export const LOOP_MAX_COUNT = 50;

export type LoopParseErrorReason =
  | "missingCount"
  | "nonNumericCount"
  | "countOutOfRange"
  | "missingText"
  | "unterminatedQuote"
  | "trailingAfterQuote";

export type LoopParseResult =
  | { ok: true; count: number; text: string }
  | { ok: false; reason: LoopParseErrorReason };

/**
 * 解析 `/loop <n> "<text>"`（也容忍无引号的整行剩余文本）。
 *
 * 语义：同一个 prompt 在后续 turn 中重复发送 n 次——不是计时循环，
 * 不是同一 turn 内重复。展开发生在 SessionPane 的普通 sendText
 * 准入路径（见 dispatchSendTextAfterConfig），每份副本走与手敲
 * n 次完全相同的队列准入，因此顺序、provenance 与排队语义一致，
 * 并自然地插入在其他已排队项之后。
 *
 * 引号规则：文本以 `"` 开头时必须以配对的 `"` 结束；引号内 `\"`
 * 转义为字面引号。引号后只允许尾随空白，否则整条拒绝——静默
 * 截断会把操作者写错的东西发出去。
 */
export function parseLoopCommand(args: string): LoopParseResult {
  const trimmed = args.trim();
  if (!trimmed) return { ok: false, reason: "missingCount" };
  const countMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const countToken = countMatch?.[1] ?? "";
  if (!/^-?\d+$/.test(countToken)) return { ok: false, reason: "nonNumericCount" };
  const count = Number.parseInt(countToken, 10);
  if (count < 1 || count > LOOP_MAX_COUNT) return { ok: false, reason: "countOutOfRange" };
  const rest = (countMatch?.[2] ?? "").trim();
  if (!rest) return { ok: false, reason: "missingText" };
  if (!rest.startsWith('"')) return { ok: true, count, text: rest };
  let text = "";
  let i = 1;
  let closed = false;
  for (; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === "\\" && rest[i + 1] === '"') {
      text += '"';
      i += 1;
      continue;
    }
    if (ch === '"') {
      closed = true;
      break;
    }
    text += ch;
  }
  if (!closed) return { ok: false, reason: "unterminatedQuote" };
  if (rest.slice(i + 1).trim()) return { ok: false, reason: "trailingAfterQuote" };
  if (!text.trim()) return { ok: false, reason: "missingText" };
  return { ok: true, count, text };
}

/**
 * 把一次 `/loop` 展开为 n 份待准入文本（纯函数，便于测试顺序）。
 * 每份都是普通 prompt 文本；准入层不感知 `/loop` 的存在。
 */
export function expandLoopTexts(count: number, text: string): string[] {
  if (!Number.isInteger(count) || count < 1) return [];
  return Array.from({ length: count }, () => text);
}

export function parseV4VisibleSlashCommand(
  content: string,
  attachments: readonly unknown[] = [],
  options: V4VisibleSlashCommandParseOptions = {},
): V4VisibleSlashCommand | null {
  const displayText = content.trim();
  if (!displayText.startsWith("/")) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(displayText);
  if (!match) return null;
  const commandName = match[1]?.toLowerCase() ?? "";
  const args = match[2]?.trim() ?? "";

  if (commandName === "plan") {
    const hasUnsupportedPayload =
      attachments.length > 0 || (options.contextAttachmentCount ?? 0) > 0;
    return {
      kind: hasUnsupportedPayload ? "unsupportedPlanShortcut" : "planShortcut",
      task: args,
      displayText,
    };
  }

  // Before the attachment gate: a picture of what is wrong travels with the first stage.
  if (commandName === "nighthunt") {
    return { kind: "nightHunt", ...parseZaicodeNightHunt(args), displayText };
  }

  if (attachments.length > 0 || (options.contextAttachmentCount ?? 0) > 0) {
    return null;
  }

  if (commandName === "loop") {
    const parsed = parseLoopCommand(args);
    return parsed.ok
      ? { kind: "loop", count: parsed.count, text: parsed.text, displayText }
      : { kind: "invalidLoop", reason: parsed.reason, displayText };
  }
  if (commandName === "compact" || commandName === "compress") {
    return { kind: "compact", displayText };
  }
  if (commandName !== "goal" && commandName !== "target") {
    return null;
  }
  if (!args) return { kind: "emptyGoal", displayText };

  const action = args.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (action === "resume") return { kind: "resumeGoal", displayText };
  if (action === "pause" || action === "clear" || action === "show") {
    return { kind: "unsupportedGoal", action, displayText };
  }
  const objective = action === "replace" ? args.replace(/^replace\s*/i, "").trim() : args;
  if (!objective) return { kind: "emptyGoal", displayText };
  return { kind: "sendGoalCommand", objective, displayText };
}

/**
 * 解析带首条输入的选择副屏命令。
 *
 * 这是 App 层的完整输入消费门：只接受整条文本，且只在没有附件/结构化上下文时
 * 命中。参数只去除首尾空白，保留正文内部的空格和换行，避免改写用户原文。
 */
export function parseSelectionSideSlashCommand(
  content: string,
  attachments: readonly unknown[] = [],
  options: SelectionSideSlashCommandParseOptions = {},
): SelectionSideSlashCommand | null {
  if (attachments.length > 0 || (options.contextAttachmentCount ?? 0) > 0) return null;
  const displayText = content.trim();
  const match = /^\/(side|btw)(?:\s+([\s\S]*))?$/i.exec(displayText);
  if (!match) return null;
  const command = match[1]?.toLowerCase() as SelectionSideSlashCommand["command"] | undefined;
  const enabledNames = options.enabledCommandNames;
  if (
    enabledNames &&
    !enabledNames.some((name) => name.trim().replace(/^\/+/, "").toLowerCase() === command)
  ) {
    return null;
  }
  const text = match[2]?.trim() ?? "";
  if (!text || !command) return null;
  return { command, text, displayText };
}

export function v4QueuedCommandText(kind: "sendText" | "sendGoalCommand", text: string): string {
  if (kind !== "sendGoalCommand") return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  return GOAL_COMMAND_RE.test(trimmed) ? text : `/goal ${trimmed}`;
}
