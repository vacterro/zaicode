/**
 * A3 审计作业的交互守卫（host 域）。
 *
 * 2026-10-24 的真实故障链（session sess_372667c0 / campaign caccaeef）：
 *
 *   1. 报告 Write 被 plan 模式拒掉；
 *   2. auditor 转而用 AskUserQuestion 问「Audit core inspection complete. Proceed?」；
 *   3. 宿主按普通会话处理，把它当成真用户提问推给 UI；
 *   4. 人点了 Proceed，wave 仍然没有产物，campaign 卡在
 *      "the core artifact file is not on disk"。
 *
 * 第 3 步是这里要堵的洞。工具面收窄（withZaicodAuditToolPolicy）让审计作业根本
 * 看不到 AskUserQuestion；但那条限制在**派发时**生效，恢复旧会话、旁路构建、
 * 宿主版本错配都可能让一个审计作业仍然问出来。所以宿主要自己有一条确定性判定：
 * 属于流程自身的提问不弹框、不等人，按「无人类回答」收口；属于安全/范围的提问
 * 照旧留给操作员。
 *
 * 边界：
 *   - 判定只看 `job.auditMetadata`（队列里由审计服务写入的可信数据）与**结构化**的
 *     题面/选项；不看 prompt，不看模型自述。
 *   - 只处理 userInput 请求；permission 请求一个字都不碰——那是运行时自己的安全门。
 *   - 绝不挑选选项，也不伪造人类批准：续行等于「用户没有回答，自行按契约判断」。
 *   - 解析一次就记一条交互事件（含分类、来源、成品、下一跳），冷启动后不重放。
 */
import type { IDisposable } from "@zcode/rpc";
import type { IZCodeAgentService, IZCodeTaskService, ZCodeAgentWorkspaceTarget } from "@zcode/services";
import {
  shouldResolveZaicodeAuditInteractionWithPolicy,
  type ZaicodeJobAuditMetadata,
  type ZaicodeAuditInteractionClass,
  type ZaicodeAuditInteractionRecord,
} from "@zcode/shared";

// The record shape lives in @zcode/shared so the durable journal and the panel
// can name it without importing a host module. Re-exported here because the
// guard is where it is produced.
export type { ZaicodeAuditInteractionRecord };

interface AuditQuestionLike {
  question?: unknown;
  options?: unknown;
  multiSelect?: unknown;
  header?: unknown;
}

/**
 * 从请求里取出「题面 + 选项标签」这对结构化字段。
 *
 * AskUserQuestion 的 questions 是数组；这里只接受能读懂的形状。读不懂就返回空数组，
 * 调用方据此保持真对话框——一个解析不了的提问绝不能被当成例行确认。
 */
export function readAuditInteractionQuestions(
  questions: unknown,
): { question: string; optionLabels: readonly string[] }[] {
  if (!Array.isArray(questions)) return [];
  const parsed: { question: string; optionLabels: readonly string[] }[] = [];
  for (const raw of questions) {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as AuditQuestionLike;
    if (typeof item.question !== "string" || item.question.trim().length === 0) return [];
    const labels: string[] = [];
    if (Array.isArray(item.options)) {
      for (const option of item.options) {
        if (!option || typeof option !== "object") return [];
        const label = (option as { label?: unknown }).label;
        if (typeof label !== "string") return [];
        labels.push(label);
      }
    }
    parsed.push({ question: item.question, optionLabels: labels });
  }
  return parsed;
}

/**
 * 一条审计交互是否应该由策略收口。
 *
 * 多题提问必须**每一题**都可续行才收口：只要有一题是人的决定，整条请求就留给操作员，
 * 因为「部分自动回答」会把一个真问题藏在一堆例行确认里。
 */
export function decideZaicodeAuditInteraction(input: {
  auditMetadata: ZaicodeJobAuditMetadata | null | undefined;
  questions: readonly { question: string; optionLabels: readonly string[] }[];
}): { resolve: boolean; classification: ZaicodeAuditInteractionClass; reason: string } | null {
  if (input.questions.length === 0) return null;
  let first: { classification: ZaicodeAuditInteractionClass; reason: string } | null = null;
  for (const question of input.questions) {
    const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
      auditMetadata: input.auditMetadata,
      question,
    });
    if (!decision.resolve) {
      return { resolve: false, classification: decision.classification, reason: decision.reason };
    }
    first ??= { classification: decision.classification, reason: decision.reason };
  }
  return first ? { resolve: true, ...first } : null;
}

/**
 * 在本作业存活期间看守该 session 的用户提问请求。
 *
 * 与旁的 provider-quota 看守同一形状：订阅者归本次运行所有，运行收尾时 dispose。
 * 订阅失败只是少一道增强，不能让派发失败——所以整段包在 try 里。
 */
export function watchAuditInteractions(options: {
  agentService: Pick<IZCodeAgentService, "onDynamicSessionEvent">;
  taskService: Pick<IZCodeTaskService, "respondElicitation">;
  workspace: ZCodeAgentWorkspaceTarget;
  sessionId: string;
  auditMetadata: ZaicodeJobAuditMetadata | null | undefined;
  jobId: string;
  /** 下一跳的描述（例如「等待 wave 产物校验」），只用于记录。 */
  nextTransition: string;
  /**
   * Durable memory of resolutions from earlier runs.
   *
   * The in-memory set below only knows one dispatch. A cold restart can
   * re-announce an interaction the previous process already answered; without
   * this the new process would answer it a second time, and it could not tell a
   * replay from a question a live wave is actually asking.
   */
  wasResolvedBefore?(interactionId: string): boolean;
  onResolved?(record: ZaicodeAuditInteractionRecord): void;
  now?(): number;
  logWarn?(message: string, error?: unknown): void;
}): IDisposable {
  const now = options.now ?? Date.now;
  const responded = new Set<string>();
  let disposable: IDisposable;
  try {
    disposable = options.agentService.onDynamicSessionEvent({
      ...options.workspace,
      sessionId: options.sessionId,
      // 与派发同一种投递语义：桌面连续会话。
      deliveryKind: "desktop-continuous",
    })((event) => {
      try {
        if (event.type !== "userInput.request") return;
        const request = event.request;
        const interactionId = request.requestId;
        // 同一 requestId 会因恢复丢失的 protocol id 而重发；策略只收口一次，
        // 否则每次重发都会再投一次应答。
        if (responded.has(interactionId)) return;
        // 冷启动后运行时会重播上一进程已经收口过的提问。磁盘上的记录是同一条
        // 判定的事实来源：已经答过就不再答，也不把它当成新问题重新分类。
        if (options.wasResolvedBefore?.(interactionId)) return;

        const decision = decideZaicodeAuditInteraction({
          auditMetadata: options.auditMetadata,
          questions: readAuditInteractionQuestions(request.questions),
        });
        if (!decision?.resolve) return;

        responded.add(interactionId);
        void options.taskService
          .respondElicitation({
            taskId: options.sessionId,
            workspacePath: options.workspace.workspacePath,
            ...(options.workspace.workspaceIdentity
              ? { workspaceIdentity: options.workspace.workspaceIdentity }
              : {}),
            requestId: interactionId,
            action: "accept",
            // 空的 answers 是 runtime 自己的「没有人类回答，继续」语义：
            // 既不是挑选项，也不是声称被批准。
            content: { answers: {} },
          })
          .then((accepted) => {
            // A resolved `false` is a delivery the runtime did NOT take. Treating it
            // as success would leave the question open while a durable record claims
            // it continued, and the replay check would then suppress every retry.
            // Same handling as a thrown error: the id stays unanswered.
            if (accepted === false) {
              responded.delete(interactionId);
              options.logWarn?.(
                `ZAICODE: audit interaction ${interactionId} was not accepted by the runtime`,
              );
              return;
            }
            options.onResolved?.({
              interactionId,
              jobId: options.jobId,
              campaignId: options.auditMetadata?.campaignId ?? "",
              waveId: options.auditMetadata?.waveId ?? "",
              classification: decision.classification,
              decisionSource: "workflow_policy",
              resolution: "continued_without_human_answer",
              timestamp: new Date(now()).toISOString(),
              nextTransition: options.nextTransition,
            });
          })
          .catch((error: unknown) => {
            // 收口失败不能静默：下一次重发会再试，但宿主需要知道这次没成。
            responded.delete(interactionId);
            options.logWarn?.("ZAICODE: audit interaction policy could not be delivered", error);
          });
      } catch (error) {
        options.logWarn?.("ZAICODE: audit interaction guard failed", error);
      }
    });
  } catch (error) {
    // 订阅这个 session 都做不到时，这道守卫等于不存在；派发本身照常进行。
    options.logWarn?.("ZAICODE: audit interaction guard could not subscribe", error);
    return { dispose: () => undefined };
  }
  return disposable;
}
