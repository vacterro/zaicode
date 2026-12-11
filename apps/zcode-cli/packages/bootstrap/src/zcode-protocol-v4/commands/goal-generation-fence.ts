// Wave 1 terminal fence（T-529）：自动 /goal 的陈旧目标复活。
//
// 一条在 generation A 还活着时被 admission 的自动命令，可能在 verifier 把 A 落成
// complete 之后才被提升。提升路径过去无条件 setTarget({status:"active"})，
// 终态目标被复活并重新开始模型执行，而没有任何新的人类决定。
//
// 判定只需要两个已在 provenance 里的事实（都由 CLI admission 记录、随 queue /
// retry / edit / restart / replay 原样继承）：
//   1. 这条命令是不是人写的（humanAuthored）；
//   2. 它对准的是哪个 goal 代次、那时是什么状态（goalGenerationId / Status）。
// 不需要新表、新 migration，也不需要第二个状态所有者。
//
// P1：自动命令要越过一个「已终态」的目标写入，还必须携带由宿主持久证明的
// over-terminal 授权（provenance.overTerminalHumanInputID：一条更晚的真实使用者
// 输入）。渲染器本地的 armedOverTerminalGoal 不能再单独构成权限——它在本进程之外
// 不可证明，栅栏只认账本。
import type { GoalStatus, SessionGoal, TurnInputProvenance } from "@zcode/contracts";

const TERMINAL_GOAL_STATUS = new Set(["complete", "budget_limited"]);

function isTerminal(status: string): boolean {
  return TERMINAL_GOAL_STATUS.has(status);
}

/** The statuses a goal generation may never be resurrected FROM. */
export function isTerminalGoalStatus(status: string): boolean {
  return isTerminal(status);
}

/** admission 时从 durable 行取代次绑定；没有 goal 就没有可证事实。 */
export async function goalGenerationBindingOf(app: {
  readTarget(): Promise<SessionGoal | null>;
}): Promise<{ id: string; status: GoalStatus } | undefined> {
  const target = await app.readTarget();
  return target ? { id: target.targetID, status: target.status } : undefined;
}

/**
 * The durable human ingress that authorizes an automatic write over an
 * ALREADY-terminal generation, read from the `session_input` ledger.
 *
 * The lineage is a `humanAuthored` row whose admission is not older than the
 * generation's own terminal write, because an operator submission that armed new
 * work over a finished goal is the new decision the fence exists to require. An
 * unreadable ledger, a missing store, or a store that cannot answer with a
 * human row is NO authorization: the automatic write is then refused.
 */
export async function overTerminalAuthorizationOf(
  app: {
    readLatestHumanIngress?(): Promise<{ id: string; time: { created: number } } | null>;
  } & {
    readTarget(): Promise<SessionGoal | null>;
  },
): Promise<string | undefined> {
  const reader = app.readLatestHumanIngress;
  if (typeof reader !== "function") return undefined;
  const target = await app.readTarget();
  if (!target || !isTerminal(target.status)) return undefined;
  const ingresses: Array<{ id: string; time: { created: number } }> = [];
  for (let i = 0; i < 64; i += 1) {
    const row = await reader();
    if (!row) break;
    ingresses.push(row);
  }
  const newest = ingresses.reduce<{ id: string; time: { created: number } } | null>(
    (best, row) => (best === null || row.time.created > best.time.created ? row : best),
    null,
  );
  if (!newest) return undefined;
  // 目标进入终态之后到达的人类输入才是新决定；更早的输入属于这一代本身。
  return newest.time.created >= target.time.updated ? newest.id : undefined;
}

/**
 * P2: reason a status→active write must be refused because it would revive a
 * terminal generation in the same targetID, or null when the write is fine.
 *
 * The only new decision that may reopen a terminal goal is a real_user ingress
 * the durable ledger proves arrived after the generation's terminal write. No
 * ledger (no reader, no human row) is NO authority: a renderer-local flag can
 * never reopen a finished goal.
 */
export function terminalReactivationRefusal(
  current: SessionGoal | null,
  humanIngress: { time: { created: number } } | null | undefined,
): string | null {
  if (!current || !isTerminal(current.status)) return null;
  if (!humanIngress || humanIngress.time.created < current.time.updated) {
    return `the goal is ${current.status}: resume needs a new operator decision`;
  }
  return null;
}

/**
 * The legacy `goalSession` op carries no admission classification, so it cannot
 * be proven human and cannot be proven automatic. It therefore only refuses what
 * the fence exists to stop -- writing over an ALREADY terminal generation. A
 * manual replace of a LIVE goal keeps its existing semantics (row-conditioned
 * write, not a silent overwrite), which the caller performs with CAS.
 */
export function unclassifiedGoalWriteReason(current: SessionGoal | null): string | null {
  if (!current || !isTerminal(current.status)) return null;
  return staleAutomaticGoalWriteReason(undefined, current);
}

/**
 * 返回拒绝原因，或 null（放行）。
 *
 * 顺序（首个命中即拒绝）：
 *  1. humanAuthored —— 操作者自己的决定永远写新一代；
 *  2. 没有代次绑定（当时没有 goal，或 Wave 1 之前的命令）而 durable 行上仍有
 *     goal —— 无法证明这条自动命令是针对哪一代决定的，拒绝；
 *  3. 绑定的代次已被替换 —— 这条命令对准的目标已经不在位；
 *  4. 绑定的代次在命令在途期间变成终态 —— 正是要拦的复活；
 *  5. 隔着已终态的目标写入，且没有宿主持久证明的授权 —— 拒绝。
 *
 * 反例（放行）：命令隔着已终态的目标被 admission（Auto Goal tail armed over a
 * finished goal，本来就要开启下一个目标），代次未变、状态未变，且宿主已在账本里
 * 证明有一条更晚的人类输入。
 */
export function staleAutomaticGoalWriteReason(
  provenance: TurnInputProvenance | undefined,
  current: SessionGoal,
): string | null {
  if (provenance?.humanAuthored === true) return null;
  const boundId = provenance?.goalGenerationId;
  const boundStatus = provenance?.goalGenerationStatus;
  if (!boundId) {
    if (current) {
      // 自动命令没有任何代次绑定仍要写 goal：放行只留给「当时没有 goal」，
      // 而 durable 行上的 goal 必须由人类授权来推进（P1）。
      if (current && isTerminal(current.status) && provenance?.overTerminalHumanInputID) {
        return null;
      }
      return "this automatic command was not decided against any goal generation: resend the goal explicitly";
    }
    return null;
  }
  if (current.targetID !== boundId) {
    return `the goal generation this automatic command targeted (${boundId}) was replaced: resend the goal explicitly`;
  }
  if (
    boundStatus !== undefined &&
    isTerminal(current.status) &&
    !isTerminal(boundStatus)
  ) {
    return `the goal generation this automatic command targeted is ${current.status}: resend the goal explicitly`;
  }
  // 已终态代次上的自动写入（Auto Goal tail 的合法场景）：必须带宿主持久证明的
  // 人类授权，否则渲染器本地状态之外的任何自动源都能复活终态目标。
  if (isTerminal(current.status) && boundStatus !== undefined && isTerminal(boundStatus)) {
    if (provenance?.overTerminalHumanInputID) return null;
    return `this automatic command writes over the ${current.status} goal generation without operator authorization: resend the goal explicitly`;
  }
  return null;
}
