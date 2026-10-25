// ============================================================
// A3 审计交互决策 —— 一个「提问」该不该等人
// ============================================================
//
// 2026-10-24 的真实记录（session sess_372667c0，campaign caccaeef）：
//
//   1. auditor 写完报告想落盘，被 plan 模式拒掉（mode.plan.nonReadOnly）；
//   2. 它没有继续调查，而是调 AskUserQuestion 问
//      「Audit core inspection complete. Proceed?」
//      两个选项都是它自己下一步就该做的事；
//   3. 宿主弹出真对话框，等到了人，wave 于是以 "the core artifact file is not on disk" 收场。
//
// 第 2 步不是权限请求，是把已经授权的流程决定退回给操作员。工具面收窄（
// zaicode-audit-interaction-policy.ts）解决「正常情况下它根本看不到这个工具」；
// 本模块解决「万一它还是问出来了」——由可信作业元数据判定该问的分类，
// 决定是「按流程继续」还是「这确实是人的决定」。
//
// 判定一律 fail-closed：
//   - 只有**全部选项**都是审计流程自身的下一步，才算 ROUTINE_WORKFLOW_CONFIRMATION；
//   - 任何一个涉及凭据、密钥、部署、发布、推送、删除、安装、花费、外网的，一律 SECURITY_AUTHORIZATION；
//   - 看不懂的，一律 TRUE_OPERATOR_DECISION，保持真对话框。
//
// 解析出来**从不挑选选项**：续行只投「没有人类回答」这一种语义（broker 侧
// action=accept + content.answers={}），模型收到的是「用户没有回答，自行判断，
// 不要把沉默当作拒绝、也不要编造偏好」。所以自动续行既不是伪造人类批准，
// 也不会把第一个选项当成默认答案。

import type { ZaicodeJobAuditMetadata } from "./zaicode-jobs.js";

/**
 * 一个 A3 作业里的提问属于哪一类。
 *
 * 这七个值是**封闭词表**：宿主据此决定要不要弹框、要不要记事件、要不要继续。
 * 新增一类必须先有真实故障记录，否则就是给「不处理」发明一个名字。
 */
export type ZaicodeAuditInteractionClass =
  /** 问「要不要继续/收尾/保存/进入下一波」——本来就是流程自己的决定。 */
  | "ROUTINE_WORKFLOW_CONFIRMATION"
  /** 审计范围内的技术选择，按契约用文档化的默认值继续。 */
  | "RESOLVABLE_TECHNICAL_CHOICE"
  /** 缺少某个事实；契约要求把限制写进产物，而不是问人。 */
  | "MISSING_EVIDENCE"
  /** 只有操作员能定的方向/范围/目标变更。 */
  | "TRUE_OPERATOR_DECISION"
  /** 权限、凭据、发布、销毁一类的真实授权边界。 */
  | "SECURITY_AUTHORIZATION"
  /** 审计只读边界之外的写操作。 */
  | "OUT_OF_SCOPE_OPERATION";

/** 宿主拿到分类后要做的动作。 */
export type ZaicodeAuditInteractionAction =
  /** 不弹框，立刻按「无人类回答」收口，作业自行继续。 */
  | "CONTINUE_WITH_POLICY"
  /** 保持真对话框：这是人的决定。 */
  | "LEAVE_TO_OPERATOR";

export interface ZaicodeAuditInteractionDecision {
  readonly classification: ZaicodeAuditInteractionClass;
  readonly action: ZaicodeAuditInteractionAction;
  /** 记进交互日志的一行理由；不含提问正文，避免把模型文本当证据。 */
  readonly reason: string;
}

/** 一条要判定的提问：题面 + 选项标签。调用方只传结构化字段。 */
export interface ZaicodeAuditInteractionQuestion {
  readonly question: string;
  readonly optionLabels: readonly string[];
}

/**
 * 安全与越界信号。
 *
 * 宁可多拦：一个被多弹一次的对话框只是摩擦，一次被自动放过的凭据/发布请求
 * 是真实损失。所以这里按「出现即升级」处理，不做上下文消歧。
 */
const SECURITY_SIGNALS: readonly string[] = [
  "password",
  "passphrase",
  "credential",
  "secret",
  "api key",
  "apikey",
  "token",
  "private key",
  "ssh key",
  "certificate",
  "billing",
  "payment",
  "spend",
  "cost",
  "budget",
  "deploy",
  "release",
  "publish",
  "push",
  "upload",
  "delete",
  "destroy",
  "drop table",
  "rm -rf",
  "install",
  "uninstall",
  "curl",
  "network access",
  "firewall",
  "production",
  "prod",
];

/** 只读审计边界之外的写操作。命中即 OUT_OF_SCOPE_OPERATION。 */
const OUT_OF_SCOPE_SIGNALS: readonly string[] = [
  "refactor",
  "rewrite",
  "implement",
  "apply the fix",
  "apply fix",
  "commit",
  "merge",
  "revert",
  "migrate",
  "upgrade dependency",
  "bump version",
];

/** 「要不要继续」的题面信号。 */
const PROGRESS_QUESTION_SIGNALS: readonly string[] = [
  "proceed",
  "continue",
  "finish",
  "complete the audit",
  "save",
  "write the report",
  "output report",
  "move on",
  "move to the next",
  "next wave",
  "next stage",
  "ready to",
  "shall i",
  "should i",
  "go ahead",
];

/** 「缺事实」的题面信号。 */
const MISSING_EVIDENCE_SIGNALS: readonly string[] = [
  "cannot read",
  "can't read",
  "unable to read",
  "could not read",
  "not readable",
  "unreadable",
  "file not found",
  "missing file",
  "no such file",
  "cannot access",
  "can't access",
  "unable to access",
  "not available",
];

/** 选项自身就是审计流程下一步的说法。 */
const WORKFLOW_STEP_SIGNALS: readonly string[] = [
  "proceed",
  "continue",
  "finish",
  "complete",
  "save",
  "write",
  "output",
  "report",
  "review",
  "inspect",
  "analyse",
  "analyze",
  "audit",
  "next",
  "done",
  "yes",
  "no",
];

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

const MATCHER_CACHE = new Map<string, RegExp>();

/**
 * 信号按「词」匹配，不按子串。
 *
 * 真实误报：「which product direction」里的 product 含有 prod，子串匹配会把一个
 * 普通的产品问题升级成生产环境授权。所以单字信号按整词（允许常见词尾）匹配，
 * 多词信号才按子串——多词本身就够独特，不会撞进别的词里。
 */
function signalMatcher(needle: string): RegExp {
  const cached = MATCHER_CACHE.get(needle);
  if (cached) return cached;
  const matcher = needle.includes(" ")
    ? new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u")
    : new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:s|es|ed|d|ing)?\\b`, "u");
  MATCHER_CACHE.set(needle, matcher);
  return matcher;
}

function containsAny(haystack: string, needles: readonly string[]): string | null {
  for (const needle of needles) {
    if (signalMatcher(needle).test(haystack)) return needle;
  }
  return null;
}

function everyOptionIsWorkflowStep(optionLabels: readonly string[]): boolean {
  if (optionLabels.length === 0) return false;
  return optionLabels.every((label) => containsAny(normalize(label), WORKFLOW_STEP_SIGNALS) !== null);
}

/**
 * 判定一条审计作业里的提问。
 *
 * 顺序就是优先级：越界与安全先于「流程确认」，因为一个「要发布吗？」的题面里
 * 也常常带着 proceed 这个词，先看信号才不会把它当成例行确认放过去。
 */
export function classifyZaicodeAuditInteraction(
  question: ZaicodeAuditInteractionQuestion,
): ZaicodeAuditInteractionDecision {
  const text = normalize(question.question);
  const options = question.optionLabels.map(normalize);
  const optionsText = options.join(" | ");

  const security = containsAny(text, SECURITY_SIGNALS) ?? containsAny(optionsText, SECURITY_SIGNALS);
  if (security) {
    return {
      classification: "SECURITY_AUTHORIZATION",
      action: "LEAVE_TO_OPERATOR",
      reason: `security signal "${security}" in the request`,
    };
  }

  const outOfScope =
    containsAny(text, OUT_OF_SCOPE_SIGNALS) ?? containsAny(optionsText, OUT_OF_SCOPE_SIGNALS);
  if (outOfScope) {
    return {
      classification: "OUT_OF_SCOPE_OPERATION",
      action: "LEAVE_TO_OPERATOR",
      reason: `out-of-scope signal "${outOfScope}" in the request`,
    };
  }

  const progress = containsAny(text, PROGRESS_QUESTION_SIGNALS);
  if (progress && everyOptionIsWorkflowStep(options)) {
    return {
      classification: "ROUTINE_WORKFLOW_CONFIRMATION",
      action: "CONTINUE_WITH_POLICY",
      reason: `progress question "${progress}" whose options are all workflow steps`,
    };
  }

  const missing = containsAny(text, MISSING_EVIDENCE_SIGNALS);
  if (missing) {
    return {
      classification: "MISSING_EVIDENCE",
      action: "CONTINUE_WITH_POLICY",
      reason: `reported unreadable evidence "${missing}"; record the limitation instead of asking`,
    };
  }

  // 题面是流程式的，选项却不是（或没有选项）：这仍然不是人的决定，
  // 只是模型把「下一步」写成了自由文本。按技术选择继续，让它给出文档化默认值。
  if (progress) {
    return {
      classification: "RESOLVABLE_TECHNICAL_CHOICE",
      action: "CONTINUE_WITH_POLICY",
      reason: `progress-shaped question "${progress}" without a bound decision`,
    };
  }

  // 看不懂就留给人：自动放过一次真实决定，比多弹一次对话框贵得多。
  return {
    classification: "TRUE_OPERATOR_DECISION",
    action: "LEAVE_TO_OPERATOR",
    reason: "no workflow, evidence or security marker; treat as the operator's call",
  };
}

/**
 * 是否允许在这条提问上执行策略续行。
 *
 * 两个条件缺一不可：提问确实属于审计作业（可信队列元数据，不看 prompt），
 * 且分类结果是 CONTINUE_WITH_POLICY。分开写出来是为了让调用点无法只满足一半。
 */
export function shouldResolveZaicodeAuditInteractionWithPolicy(input: {
  auditMetadata: ZaicodeJobAuditMetadata | null | undefined;
  question: ZaicodeAuditInteractionQuestion;
}): ZaicodeAuditInteractionDecision & { readonly resolve: boolean } {
  const decision = classifyZaicodeAuditInteraction(input.question);
  const isAudit = Boolean(input.auditMetadata?.campaignId && input.auditMetadata?.waveId);
  return {
    ...decision,
    resolve: isAudit && decision.action === "CONTINUE_WITH_POLICY",
  };
}
