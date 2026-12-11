/**
 * ZAICODE 任务执行器（host 域）。
 *
 * 把队列任务转为真实的上游运行时执行，路径与 automation / off-peak 派发一致：
 * IZCodeTaskService.createTask -> sendPrompt -> onDynamicTaskTerminalOutcome 终态回写。
 * ZAICODE 只保存 sessionId 引用与执行结果，不复制会话状态机；
 * 编排委托（Coordinator -> worker）由队列服务在终态回写时按 delegation 字段入队子任务。
 */
import {
  IModelSelectionService,
  IZCodeAgentService,
  IZCodeTaskService,
  IZaicodeJobService,
  type ServiceCollection,
  type ZaicodeJobExecutionHandle,
  type ZaicodeJobExecutor,
} from "@zcode/services";
import {
  describeProviderQuotaRoute,
  describeZaicodRouteFailure,
  isZaicodeRawCommand,
  isZaicodeAuditJob,
  pickZaicodeFallbackPool,
  resolveProviderQuotaRoute,
  ZAICODE_FAILOVER_POOL_ORDER,
  resolveZaicodRoutePlan,
  zaicodeChildInstructions,
  zaicodeDelegationInstructions,
  zaicodeJobTaskText,
  withZaicodAuditToolPolicy,
} from "@zcode/shared";
import type { ZaicodeDelegationSpool } from "./zaicodeDelegationSpool.js";
import { watchProviderQuotaCircuit } from "./hostProviderQuotaCircuit.js";
import { watchAuditInteractions } from "./zaicodeAuditInteractionGuard.js";
import { clearDirectorAuditSessionContext } from "@zcode/services/node";
import type { IZaicodeAuditInteractionJournal } from "@zcode/services/node";

/**
 * What the host knows when a job really ends. It is produced only from the
 * runtime's own terminal callback, which is why it is safe to admit audit work
 * from it and unsafe to admit it from anything a model writes.
 */
export interface ZaicodeTerminalOutcomeEvent {
  jobId: string;
  workspaceKey: string;
  workspacePath: string;
  agentId: string;
  /** The runtime session (task id) that ran the job, when it started. */
  sessionId: string | null;
  /** The task identity this completion belongs to. */
  taskId: string;
  outcome: string;
  title: string;
  /** True when the host dispatched this job as an audit wave (from durable job.auditMetadata). */
  isAuditJob?: boolean;
  /** Audit campaign id when this job is an audit wave. */
  auditCampaignId?: string | null;
}

interface ZaicodeRunDispatchDeps {
  /** 与 automation 相同的目标解析：远端 workspace 走远端 host，本地走 activeServices。 */
  resolveServices: (request: {
    workspacePath: string;
    workspaceIdentity?: string;
  }) => ServiceCollection;
  logWarn: (message: string, error?: unknown) => void;
  /** 非失败事实（例如由流程策略收口的交互）。缺席即不记录，派发照常。 */
  logInfo?: (message: string) => void;
  /** Runtime delegation channel (T-10); absent = no agent-initiated delegation. */
  delegationSpool?: ZaicodeDelegationSpool;
  /**
   * Durable record of interactions a workflow policy resolved. Absent = the
   * guard still works for one run, but a resolved question could be answered
   * again after a restart.
   */
  auditInteractions?: IZaicodeAuditInteractionJournal;
  /**
   * Called once, after a terminal outcome was durably written. The audit loop
   * admits from this and nothing else; a host that omits it simply runs no
   * automatic audits.
   */
  onTerminalOutcome?: (event: ZaicodeTerminalOutcomeEvent) => void;
}

/** 任务正文 = agent 指令 + 分隔线 + 任务标题与指令；不在队列层改写 agent 人格。 */
export function buildZaicodeJobPrompt(input: {
  jobId: string;
  jobTitle: string;
  jobInstructions: string;
  agentInstructions: string;
  /** Delegation or helper paragraph (T-10), appended after the task. */
  delegationSection?: string;
}): string {
  // SRC-038 hit and go: an empty task runs `/goal cc all`; a slash command or a bare SAIPEN
  // shortcut goes alone and first -- behind a persona paragraph it would be plain prose, and
  // the SAIPEN operator template would file it as a new ticket.
  const task = zaicodeJobTaskText(input.jobInstructions);
  if (isZaicodeRawCommand(task)) return task;
  const sections = [input.agentInstructions.trim()];
  sections.push("---");
  sections.push(`ZAICODE task ${input.jobId}: ${input.jobTitle}`.trim());
  sections.push(task);
  if (input.delegationSection) sections.push(input.delegationSection.trim());
  return sections.filter((section) => section.length > 0).join("\n\n");
}

type ZaicodeModelSelection = NonNullable<
  ReturnType<typeof resolveZaicodRoutePlan>["resolvedSelection"]
>;

/**
 * An agent may omit reasoning (the Solo preset) or carry a level from another
 * model. Models such as SAIFREN require one even when the agent did not choose
 * it. Use a supported default before task creation; keep a valid choice.
 */
export function clampZaicodeReasoningLevel(
  selection: ZaicodeModelSelection,
  supportedLevels: readonly string[] | undefined,
): ZaicodeModelSelection {
  const requested = selection.options?.reasoningLevel;
  if (!supportedLevels || supportedLevels.length === 0) return selection;
  if (requested && supportedLevels.includes(requested)) return selection;
  const fallback = supportedLevels.includes("medium") ? "medium" : supportedLevels[0]!;
  return { ...selection, options: { ...selection.options, reasoningLevel: fallback } };
}

export function createZaicodeJobExecutor(deps: ZaicodeRunDispatchDeps): ZaicodeJobExecutor {
  return async ({ job, agent }): Promise<ZaicodeJobExecutionHandle> => {
    const services = deps.resolveServices({
      workspacePath: job.workspacePath,
      ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
    });
    const taskService = services.getOptional(IZCodeTaskService);
    if (!taskService) throw new Error("ZAICODE executor: IZCodeTaskService 不可用");
    const jobService = services.getOptional(IZaicodeJobService);

    // 路由抽象（MILESTONE H）：把配置的 agent 路由引用解析成一次执行选择。
    // 未解析（缺完整选择 / 未来后端未实现）时直接失败，让队列记录可解释原因，
    // 绝不把展示用 provider/model 引用伪装成执行身份。
    const routePlan = resolveZaicodRoutePlan({
      agentId: agent.id,
      role: agent.role,
      ...(agent.modelSelection ? { configuredSelection: agent.modelSelection } : {}),
      ...(agent.providerRef ? { providerRef: agent.providerRef } : {}),
      ...(agent.modelRef ? { modelRef: agent.modelRef } : {}),
      ...(agent.backend ? { backend: agent.backend } : {}),
    });
    let resolvedSelection = routePlan.resolvedSelection ?? undefined;
    if (routePlan.failureClassification !== "none") {
      // SRC-038: an agent without a pool borrows ZAICODE's free pool instead of failing.
      const view = await services
        .getOptional(IModelSelectionService)
        ?.getView()
        .catch(() => null);
      const fallback = view ? pickZaicodeFallbackPool(view.providers, ZAICODE_FAILOVER_POOL_ORDER) : null;
      if (!fallback) throw new Error(describeZaicodRouteFailure(routePlan, agent.name));
      resolvedSelection = fallback;
    }
    if (resolvedSelection) {
      const view = await services
        .getOptional(IModelSelectionService)
        ?.getView()
        .catch(() => null);
      // SRC-116 TRACK B: a route proven quota-exhausted is not re-tried on every job. One
      // resolver, asked once here for every dispatch path a ZAICODE run can take, decides the
      // effective route and says so out loud, so the queue never claims GLM while running SAIFREN.
      const routingNow = Date.now();
      const route = resolveProviderQuotaRoute({
        requested: resolvedSelection,
        fallback: view
          ? pickZaicodeFallbackPool(view.providers, ZAICODE_FAILOVER_POOL_ORDER, {
              excludeRoute: resolvedSelection,
              now: routingNow,
            })
          : null,
        now: routingNow,
      });
      if (route.fallback) {
        deps.logWarn(
          `ZAICODE: ${describeProviderQuotaRoute(resolvedSelection.providerId, route)} (job=${job.id})`,
        );
        resolvedSelection = route.selection;
      }
      try {
        // The view was already read above to pick the fallback pool. Re-read only when
        // that read failed, so one dispatch asks the selection service once, not twice --
        // and the throw here still stays contained the way the clamp always was.
        const effectiveView =
          view ?? (await services.getOptional(IModelSelectionService)?.getView());
        const model = effectiveView?.providers
          .find((provider) => provider.providerId === resolvedSelection!.providerId)
          ?.models.find((candidate) => candidate.modelId === resolvedSelection!.modelId);
        resolvedSelection = clampZaicodeReasoningLevel(
          resolvedSelection,
          model?.config.optionSpecs.reasoningLevel.values,
        );
      } catch (error) {
        deps.logWarn(
          `ZAICODE: model catalog unavailable for reasoning check (job=${job.id})`,
          error,
        );
      }
    }

    // yolo is the ZAICODE default (full access); plan is the only restriction.
    // "auto"/absent keeps the upstream runtime default, which is yolo.
    const mode: "plan" | "yolo" | undefined =
      agent.toolPolicy.permissionMode === "plan"
        ? "plan"
        : agent.toolPolicy.permissionMode === "yolo"
          ? "yolo"
          : undefined;
    // toolPolicy -> runtime 工具面：denylist 优先于 allowlist（denylist ⊲ allowlist）。
    // 客户端先滤掉冲突项，再分别透传；空/未配置列表一律省略，保留上游默认行为。
    const disallowedSet = new Set(agent.toolPolicy.disallowedTools ?? []);
    const allowedTools = (agent.toolPolicy.allowedTools ?? []).filter(
      (toolName) => !disallowedSet.has(toolName),
    );
    const toolAllowlist = allowedTools.length > 0 ? allowedTools : undefined;
    // 审计 wave 作业按队列元数据再减一个会话确认工具：auditor 不得把「已经授权、
    // 接下来就该做」的流程决定退回给操作员。判定只看 job.auditMetadata，不看 prompt。
    const auditDisallowed = withZaicodAuditToolPolicy({
      auditMetadata: job.auditMetadata,
      disallowedTools: agent.toolPolicy.disallowedTools,
    });
    const toolDenylist =
      auditDisallowed && auditDisallowed.length > 0 ? [...auditDisallowed] : undefined;
    // 工具面限制只在真实运行首轮生效：createTask/createSession 不建模 tool allow/deny，
    // 真正落到 runtime 的是下面 sendPrompt -> sendConversationCommandV4 的 toolAllowlist/toolDenylist。
    // 因此这里绝不把 allow/deny 塞进 createTask（那是无效透传，会假装成一道执行边界）。
    if (!job.runId) throw new Error(`ZAICODE executor: job ${job.id} 缺少 runId`);
    // SAIHANDOFF-14 §6 (T-686): FRESH_CONTEXT_PER_REVIEW_ROUND。core 波次是每个递归
    // 评审 round 的第一波：派发前把同一私有镜像会话的活动分支截回起点，让新 round 的
    // 推理不背之前 round 的累积转写。同一 round 内的 second/performance 保留有界上下文
    //（§3 波次顺序性）。§14 步骤 9：direct 评审同样按 round 截断——每次 DIRECT REVIEW
    // 都是独立的一轮检查，必须从新鲜上下文开始。围栏失败绝不阻塞 round——按有界上下文
    // 继续并记录原因。
    if (
      job.auditMetadata?.directorMirror &&
      (job.auditMetadata.waveId === "core" || job.auditMetadata.waveId === "direct")
    ) {
      const fenceAgent = services.getOptional(IZCodeAgentService);
      if (fenceAgent) {
        try {
          const fence = await clearDirectorAuditSessionContext(fenceAgent, {
            workspacePath: job.workspacePath,
            ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
          });
          (fence.cleared ? deps.logInfo : deps.logWarn)?.(
            `ZAICODE: director audit context fence ${fence.cleared ? "cut" : "skipped"} (job=${job.id}, round=${job.auditMetadata.waveId}): ${fence.reason}`,
          );
        } catch (error) {
          deps.logWarn(`ZAICODE: director audit context fence failed (job=${job.id})`, error);
        }
      }
    }
    const task = await taskService.createTask({
      workspacePath: job.workspacePath,
      ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
      ...(resolvedSelection ? { modelSelection: resolvedSelection } : {}),
      ...(mode ? { mode } : {}),
      deferPersistenceUntilFirstPrompt: true,
      ...(job.auditMetadata?.directorMirror ? { directorAuditMirror: true } : {}),
    });
    const taskId = task.taskId;
    // Each wave owns a separate input and terminal callback in the shared audit session.
    const traceId = job.auditMetadata?.directorMirror ? job.runId : task.traceId;
    const runId = job.runId;
    const attempt = job.attempt;

    // T-10: a top-level job whose role may delegate gets its own request folder for this run;
    // a helper gets told who asked and how to report. The queue service decides every request.
    let delegationSection: string | undefined;
    if (jobService && deps.delegationSpool) {
      try {
        if (job.parentJobId) {
          const parent = await jobService.get(job.parentJobId);
          delegationSection = zaicodeChildInstructions({
            parentJobId: job.parentJobId,
            parentTitle: parent?.title ?? "",
          });
        } else {
          const policy = await jobService.getDelegationPolicy();
          if (policy.parentRoles.includes(agent.role) && policy.maxChildrenPerParent > 0) {
            const spoolDir = await deps.delegationSpool.open(job.id, runId, jobService);
            delegationSection = zaicodeDelegationInstructions({ spoolDir, policy });
          }
        }
      } catch (error) {
        deps.logWarn(`ZAICODE: delegation channel unavailable (job=${job.id})`, error);
      }
    }

    // T-168: 让本进程成为记账的那一端。CLI 子进程看得见 adapter 层的分类，宿主看不见，
    // 所以这次运行期间订阅它已经在发的事实流，把「已证实欠费」记进上面那道闸门读的同一张表。
    // 订阅寿命等于这次运行：终态回写先释放它，长运行也不会攒监听器。取不到 agent service
    // 就跳过订阅——记账是增强，派发本身绝不能因为它开不起来。
    const agentService = services.getOptional(IZCodeAgentService);
    const quotaCircuitWatch = agentService
      ? watchProviderQuotaCircuit({
          agentService,
          target: {
            workspacePath: job.workspacePath,
            ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
          },
          logWarn: (message, error) => deps.logWarn(`ZAICODE: ${message} (job=${job.id})`, error),
        })
      : null;

    // A3 审计作业的交互守卫：工具面收窄让 auditor 看不到 AskUserQuestion，但恢复旧会话
    // 或宿主版本错配仍可能让它问出来。问的是流程自身的下一步就不弹框、不等人，按
    // 「无人类回答」收口；安全/范围的提问照旧留给操作员。判定只信 job.auditMetadata。
    const auditInteractionGuard = agentService
      ? (() => {
          try {
            return watchAuditInteractions({
              agentService,
              taskService,
              workspace: {
                workspacePath: job.workspacePath,
                ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
              },
              sessionId: taskId,
              auditMetadata: job.auditMetadata,
              jobId: job.id,
              nextTransition: "await the wave artifact; the scheduler decides the next wave",
              // The journal outlives this process: a restart must not answer a
              // question the previous run already resolved.
              ...(deps.auditInteractions
                ? { wasResolvedBefore: (id: string) => deps.auditInteractions!.wasResolved(id) }
                : {}),
              onResolved: (record) => {
                // Persist before logging: a crash between the two must not lose
                // the resolution while the log says it happened.
                try {
                  deps.auditInteractions?.record(record);
                } catch (error) {
                  deps.logWarn(`ZAICODE: audit interaction record could not be written (job=${job.id})`, error);
                }
                deps.logInfo?.(
                  `ZAICODE: audit interaction ${record.interactionId} resolved by workflow policy (${record.classification}, job=${record.jobId}, wave=${record.waveId})`,
                );
              },
              logWarn: (message, error) => deps.logWarn(`ZAICODE: ${message} (job=${job.id})`, error),
            });
          } catch (error) {
            // 守卫是增强，派发本身不能因为它开不起来。
            deps.logWarn(`ZAICODE: audit interaction guard unavailable (job=${job.id})`, error);
            return null;
          }
        })()
      : null;

    const terminalSubscription = jobService
      ? taskService.onDynamicTaskTerminalOutcome(taskId)((result) => {
        if (result.inputId !== traceId) return;
        terminalSubscription?.dispose();
        quotaCircuitWatch?.dispose();
        auditInteractionGuard?.dispose();
        deps.delegationSpool?.close(job.id);
        void jobService
          .reportRunOutcome({
            jobId: job.id,
            runId,
            attempt,
            outcome: result.outcome,
            ...(result.error ? { error: result.error } : {}),
          })
          .then(() => {
            // 终态已持久化之后才通知审计层：队列里的终态才是准入证据，
            // 运行时的回调不是。审计层失败也绝不回写队列。
            deps.onTerminalOutcome?.({
              jobId: job.id,
              workspaceKey: job.workspaceKey,
              workspacePath: job.workspacePath,
              agentId: agent.id,
              sessionId: taskId,
              taskId: job.id,
              outcome: result.outcome,
              title: job.title,
              isAuditJob: isZaicodeAuditJob(job.auditMetadata),
              auditCampaignId: job.auditMetadata?.campaignId ?? null,
            });
          })
          .catch((error: unknown) => {
            deps.logWarn(`ZAICODE 终态回写失败: job=${job.id}`, error);
          });
      })
      : undefined;

    try {
      await taskService.sendPrompt({
        taskId,
        traceId,
        content: buildZaicodeJobPrompt({
          jobId: job.id,
          jobTitle: job.title,
          jobInstructions: job.instructions,
          agentInstructions: agent.instructions,
          ...(delegationSection ? { delegationSection } : {}),
        }),
        clientMode: "desktop-continuous",
        ...(resolvedSelection ? { modelSelection: resolvedSelection } : {}),
        ...(toolAllowlist ? { toolAllowlist } : {}),
        ...(toolDenylist ? { toolDenylist } : {}),
        ...(job.auditMetadata?.campaignId ? { auditCampaignId: job.auditMetadata.campaignId } : {}),
      });
    } catch (error) {
      // 派发失败不会有终态回写来收口这条订阅，必须在这里放掉，否则每次失败都漏一个监听器。
      terminalSubscription?.dispose();
      quotaCircuitWatch?.dispose();
      auditInteractionGuard?.dispose();
      throw error;
    }

    return {
      sessionId: taskId,
      ...(resolvedSelection ? { actualModelSelection: resolvedSelection } : {}),
      stop: async () => {
        deps.delegationSpool?.close(job.id);
        await taskService.stopGeneration({
          taskId,
          workspacePath: job.workspacePath,
          ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
        });
      },
    };
  };
}
