// ============================================================
// A3 审计作业的交互策略 —— 哪种「提问」根本不该问人
// ============================================================
//
// 2026-10-24 的真实会话：auditor 查完 AUDIT CORE，不写报告，而是弹出
// 「Audit core inspection complete. Proceed?」，两个选项都是它自己下一步该做的事。
// 这不是权限请求，是把已经授权的流程决定退回给操作员。
//
// 光在 prompt 里写「别问」不够：模型仍然可以调 AskUserQuestion，宿主照样会弹出真对话框。
// 所以这里给出一条**确定性的、按可信作业元数据判定**的策略，供宿主在执行前裁剪工具面。
//
// 关键边界：
//   - 判定只看 `job.auditMetadata`（审计服务写入的队列数据），不看 prompt 文本。
//     prompt 是模型可读可复述的文本，不能当成授权来源。
//   - 只对「审计 wave 作业」生效；普通交互对话的工具面一个字都不动。
//   - 只削减 AskUserQuestion 这一个会话确认工具，不碰任何权限检查、安全机制、
//     只读限制或宿主其它门。

import type { ZaicodeJobAuditMetadata } from "./zaicode-jobs.js";

/** 会话确认工具的工具名（与 core 的 ASK_USER_QUESTION_TOOL_NAME 同一字符串）。 */
export const ZAICODE_ASK_USER_QUESTION_TOOL_NAME = "AskUserQuestion";

/**
 * 计划模式工具名，与 core 的 ENTER/EXIT_PLAN_MODE_TOOL_NAME 同一字符串。
 *
 * SAIHANDOFF-5 §5：一次已经授权的只读审计里，模型仍能把「提出实施计划并请人
 * 批准」当成下一步。ExitPlanMode 需要人类点批准（plan.exit），于是无人值守的
 * 审计就停在一个它根本不该发起的对话框上——这是审计缺陷，不是安全边界。
 * 审计角色不拥有实施权限，也不能靠"批准计划"把自己变成实施者。
 */
export const ZAICODE_ENTER_PLAN_MODE_TOOL_NAME = "EnterPlanMode";
export const ZAICODE_EXIT_PLAN_MODE_TOOL_NAME = "ExitPlanMode";

/**
 * A3 审计作业里不应暴露给模型的会话确认工具。
 *
 * 为什么是「不暴露」而不是「拒绝」：模型看不到工具就不会把它当成一个可用的下一步；
 * 而这正是缺陷形态——把已授权的流程决定当成需要人类批准的问题。真正需要授权的事
 * 仍然由宿主自己记录 blocker，不依赖模型发问。
 */
export const ZAICODE_AUDIT_DISALLOWED_TOOLS: readonly string[] = [
  ZAICODE_ASK_USER_QUESTION_TOOL_NAME,
  // §5: an already authorized auditor neither enters a planning phase nor asks
  // for approval to stop planning; both would hand a routine wave step to a human.
  ZAICODE_ENTER_PLAN_MODE_TOOL_NAME,
  ZAICODE_EXIT_PLAN_MODE_TOOL_NAME,
];

/**
 * 这个作业是不是 A3 审计 wave。
 *
 * 只信队列里由审计服务写入的元数据。`campaignId` 与 `waveId` 都是 schema 必填，
 * 所以一个结构完整的 auditMetadata 就足以证明宿主自己把它当作审计 wave 派发。
 */
export function isZaicodeAuditJob(
  auditMetadata: ZaicodeJobAuditMetadata | null | undefined,
): boolean {
  if (!auditMetadata) return false;
  return Boolean(auditMetadata.campaignId && auditMetadata.waveId);
}

export const ZAICODE_AUDIT_WAVE_PRODUCER_ID = "zaicode-audit-wave";

/**
 * 把作业级禁用名单并进 agent 自己的 denylist。
 *
 * 返回 undefined 表示「没有任何禁用项」，调用方据此保持上游默认行为，
 * 不写一个空数组去假装一道边界。
 */
export function withZaicodAuditToolPolicy(input: {
  auditMetadata: ZaicodeJobAuditMetadata | null | undefined;
  disallowedTools: readonly string[] | undefined;
}): readonly string[] | undefined {
  if (!isZaicodeAuditJob(input.auditMetadata)) return input.disallowedTools;
  const merged = new Set(input.disallowedTools ?? []);
  for (const toolName of ZAICODE_AUDIT_DISALLOWED_TOOLS) merged.add(toolName);
  return merged.size > 0 ? [...merged] : undefined;
}
