# ZAICODE CLEAR 生命周期（T-562）

一个 CLEAR 点击 = 一个会话级操作 = 一个 Host 命令 = 一次权威确认。
本 spec 说明唯一所有者、阶段、两段截止时间与「确认必须与真实 mutation 关联」的判据。

## 所有者

| 事实 | 所有者 | 说明 |
| --- | --- | --- |
| 操作（operationId、阶段、after、时间戳） | `packages/ui/src/zaicode/zaicodeClearSession.ts` 的 `useZaicodeClearSession` | renderer 本地事实：只表示「用户点击到哪里了」，不是 Host 已执行的证明 |
| 命令分发 | `SessionPane`（唯一持有 session lease 的地方） | `claim()` 原子认领后再 `dispatchCommand("clearConversation")` |
| 会话是否真的清空 | Host 权威投影（订阅快照） | 只有「比派发/受理水位更新且零行」的投影才算 verified |
| 命令受理水位 | `CommandAck.revisionAtDecision` | Host 在决定该命令那一刻的会话 revision；派发时无快照时用它作为基线 |

不得新增第二个 CLEAR 状态机、第二个重试所有者或第二条写入路径。

## 状态机

```text
click ──► requested ──claim()──► admitted ──ACK accepted──► clearing ──权威空投影──► verified
             │                      │                          │
     4s 无 pane 认领            30s 无 ACK                30s 无确认（自受理起）
             ▼                      ▼                          ▼
          failed(unclaimed)   failed(unacknowledged)      failed(verifyTimeout)
```

- `admitted` 是「已认领、命令在途」，通常极短；但前台抢占或传输停滞时它可以很长，因此必须有界。
- `noop` ACK = 会话本来就空：直接 `verified`，并在同一次 settle 里保留 `after`。
- 迟到的 ACK 可以把 `failed(unacknowledged)` 纠正为 `clearing`：超时只报告「UI 不知情」，
  不宣称 Host 取消，也不把不确定说成确定失败。

## 截止时间（两段，各自从所属阶段起算）

| 常量 | 起点 | 结局 |
| --- | --- | --- |
| `CLEAR_CLAIM_DEADLINE_MS` = 4s | `requestedAt` | `failed(unclaimed)`：没有任何 pane 在展示该会话 |
| `CLEAR_ADMIT_DEADLINE_MS` = 30s | `requestedAt` | `failed(unacknowledged)`：Host 没有回 ACK；不重发破坏性命令 |
| `CLEAR_VERIFY_DEADLINE_MS` = 30s | `admittedAt`（缺失时退回 `requestedAt`） | `failed(verifyTimeout)`：Host 受理了但权威投影未确认 |

受理之前的时间绝不能计入确认窗口：否则前台抢占 28 秒后，用户会在 ACK 到达后立刻看到
`verifyTimeout`。最坏总时长因此有界（30s + 30s），且两段各自表达不同事实。

## 确认判据

```text
baseline = projectionRevisionAtDispatch ?? baselineRevisionAtAdmission
verified ⇔ baseline 已知 ∧ projection.revision > baseline ∧ projection.totalCount === 0
```

- 两条基线都没有（派发前没有快照、ACK 也未带决策 revision）⇒ **不确认**，按 `verifyTimeout` 收口。
  没有基线时空投影无法区分「CLEAR 之后」与「CLEAR 之前的旧状态」。
- 旧 revision 或仍有行 ⇒ 继续等待，不把旧历史当作清空证据。
- `noop` 不进入本判据：Host 已声明空会话，不需要投影证明。

## Shift+START 跟进

- 跟进命令随操作携带（`after`），不另开操作。
- 只在 CLEAR 得到 `verified`（或 `noop`）之后交给 composer，绝不提前。
- 认领之后到达的 Shift+START 必须写进仍在途的操作记录；`noop` 分支读取**当前存活记录**的
  `after`，不是认领时的快照，否则后到的跟进会被丢掉。

## 已知边界（未在本 spec 解决）

- `useZaicodeClearSession` 是 renderer 本地注册表：两个窗口同时 CLEAR 同一会话会各自
  生成 commandId。跨窗口 at-most-once 只能由 Host 命令准入/lease 保证，本模块不断言它。
- 关闭播放的 pane 上的操作保持 `requested`，由下一个展示该会话的 pane 认领并收口。

## 验收

- 一次点击 → 一个操作 → 一个 Host 命令 → 一个权威结果；未解决的结果标记为不确定，而非成功或确定失败。
- `admitted` 不会无限停留；按钮不会永久禁用。
- 无基线的操作不会把无关空投影当作成功。
- 两种 Shift+START 顺序都不丢跟进、不重复派发。
- T-142 与既有 CLEAR 回归保持通过。
