// session_input 账本仓库。
// 语义：admitted（已接受）→ promoted（与 user message/parts 同事务落 transcript）
// / cancelled / discarded / failed。promotion 的原子性是硬要求：杜绝
// 「queue 已消费但 transcript 无 user message」的孤儿窗口（旧 drain 跨 store 无事务）。
import type { DatabaseSync } from "node:sqlite";
import type {
  DiscardedSessionInputFinding,
  MessageInfo,
  MessagePart,
  SessionId,
  SessionInputDelivery,
  SessionInputRecord,
  SessionInputStatus,
  TurnInputIntentMetadata,
} from "@zcode/contracts";
import { encodeJson } from "../json.js";
import { SessionInputNotPromotableError } from "../errors.js";
import { messages as readMessages, saveMessage, savePart } from "./messages.js";
import * as sessionEntryRepository from "./session-entries.js";

interface SessionInputRow {
  id: string;
  session_id: string;
  kind: string;
  delivery: string;
  payload: string;
  admitted_sequence: number;
  promoted_sequence: number | null;
  promoted_message_id: string | null;
  status: string;
  status_reason: string | null;
  time_created: number;
  time_updated: number;
}

export async function saveSessionInput(
  db: DatabaseSync,
  input: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  },
): Promise<void> {
  const now = Date.now();
  // admitted_sequence 按 session 内账本单调分配；同 id 重入会用 runtime 的实际
  // kind/delivery/payload 修正执行前预 admission，同时保留原序与状态（幂等）。
  //
  // T-425：重入的 payload 只由 TurnSteerQueued 事件重建（admission、每次
  // 附件替换、冷恢复重放都会走到这里），因此它看不见 admission 单独写下的键。
  // 整段替换会把这些事实静默删掉：`sourceCommandType` 是 createSession ACK
  // 丢失后查重所依赖的键（create-session-command-fact.ts:16），顶层
  // `attachments`/`sharedContextRefs` 则是 admission 的另两份镜像。这里按
  // 「写入方拥有」划分：text/intent/conversationInputIntent 以新 payload 为准
  // （缺省即删除，避免陈旧值残留），其余键从旧行带过来。
  //
  // 不用裸 json_patch：它永远不会删除键，旧 intent 会在新 payload 没有 intent
  // 时继续存活，正是冷热分叉。这里的两个输入键集不相交，patch 只承担“保留 +
  // 追加”，删除语义由上面那句 not in 保证。
  db.prepare(
    `
      insert into session_input (
        id, session_id, kind, delivery, payload,
        admitted_sequence, status, time_created, time_updated
      )
      values (
        ?, ?, ?, ?, ?,
        (
          select coalesce(max(admitted_sequence), -1) + 1
          from session_input
          where session_id = ?
        ),
        'admitted', ?, ?
      )
      on conflict(id) do update set
        kind = excluded.kind,
        delivery = excluded.delivery,
        payload = case
          -- 历史行可能是非 JSON 文本；json_each 会整条报错，此时只能整段替换。
          when not json_valid(session_input.payload) then excluded.payload
          else json_patch(
            coalesce(
              (
                select json_group_object(key, value)
                from json_each(session_input.payload)
                where key not in ('text', 'intent', 'conversationInputIntent')
              ),
              '{}'
            ),
            excluded.payload
          )
        end,
        time_updated = excluded.time_updated
      `,
  ).run(
    input.id,
    input.sessionID,
    input.kind,
    input.delivery,
    encodeJson(input.payload) ?? "{}",
    input.sessionID,
    now,
    now,
  );
}

function decodePayload(raw: string): { text: string; [key: string]: unknown } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? ({ text: "", ...(parsed as Record<string, unknown>) } as {
          text: string;
          [key: string]: unknown;
        })
      : { text: "" };
  } catch {
    return { text: "" };
  }
}

interface SessionInputPatch {
  delivery?: SessionInputDelivery;
  id: string;
  intent?: TurnInputIntentMetadata;
  text?: string;
  queuePosition?: number;
  /**
   * T-425: the replacement attachment refs of a still-queued item.
   *
   * Absent means "leave them alone" -- an empty array is the real instruction
   * "this item now carries none", so presence, never length, decides. The
   * caller has already materialised the bytes; this layer only rewrites the
   * reference the recovery path will read.
   */
  attachments?: TurnInputIntentMetadata["attachmentRefs"];
}

function patchObject(value: unknown, patch: SessionInputPatch): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const current = value as Record<string, unknown>;
  const order = current.order;
  const intent = patch.intent;
  return {
    ...current,
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    // T-425: presence decides, so `[]` clears and absence preserves. Written in
    // the same object literal as the rest of the patch, which is what makes a
    // replace atomic with the text/order/delivery rewrite it travels with.
    ...(patch.attachments !== undefined ? { attachments: patch.attachments } : {}),
    ...(patch.queuePosition !== undefined || intent?.queuePosition !== undefined
      ? {
          order:
            order && typeof order === "object" && !Array.isArray(order)
              ? {
                  ...(order as Record<string, unknown>),
                  queuePosition: patch.queuePosition ?? intent?.queuePosition,
                }
              : { queuePosition: patch.queuePosition ?? intent?.queuePosition },
        }
      : {}),
    ...(intent
      ? {
          delivery: {
            requested: intent.requestedDelivery,
            admitted: intent.admittedDelivery,
            ...(intent.fallbackReasonCode ? { fallbackReasonCode: intent.fallbackReasonCode } : {}),
          },
          steer: intent.fallbackReasonCode
            ? { state: "fellBack", reasonCode: intent.fallbackReasonCode }
            : current.steer,
        }
      : {}),
  };
}

/** queue edit/reorder 必须同步更新 durable intent，避免 CLI restart 后恢复旧 payload。 */
export async function updateSessionInputs(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    updates: SessionInputPatch[];
  },
): Promise<void> {
  if (input.updates.length === 0) return;
  const read = db.prepare(
    "select delivery, payload from session_input where id = ? and session_id = ? and status = 'admitted'",
  );
  const write = db.prepare(
    "update session_input set delivery = ?, payload = ?, time_updated = ? where id = ? and session_id = ? and status = 'admitted'",
  );
  db.exec("begin immediate");
  try {
    const now = Date.now();
    for (const update of input.updates) {
      const row = read.get(update.id, input.sessionID) as
        | { delivery: SessionInputDelivery; payload: string }
        | undefined;
      if (!row) continue;
      const payload = decodePayload(row.payload);
      if (update.text !== undefined) payload.text = update.text;
      if ("conversationInputIntent" in payload) {
        payload.conversationInputIntent = patchObject(payload.conversationInputIntent, update);
      }
      // T-425: admission writes this top-level copy alongside the two intent
      // records. The patch re-states it rather than only refreshing it when
      // present: a queue replace re-emits TurnSteerQueued, whose ledger upsert
      // arrives with no top-level attachments key, so "present" is not a safe
      // test for whether a reader still has a value to compare.
      if (update.attachments !== undefined) {
        payload.attachments = update.attachments;
      }
      // 兼容当前 runtime metadata；新写入权威格式仍是 conversationInputIntent。
      if (update.intent) {
        payload.intent = update.intent;
      } else if (
        "intent" in payload &&
        (update.queuePosition !== undefined || update.attachments !== undefined)
      ) {
        // T-425: the legacy shape carries no conversationInputIntent, so a
        // replace that only touched that object would be a silent no-op here
        // and the recovery path would keep reading the old bytes.
        const intent = payload.intent;
        if (intent && typeof intent === "object" && !Array.isArray(intent)) {
          payload.intent = {
            ...(intent as Record<string, unknown>),
            ...(update.queuePosition !== undefined ? { queuePosition: update.queuePosition } : {}),
            ...(update.attachments !== undefined ? { attachmentRefs: update.attachments } : {}),
          };
        }
      }
      write.run(
        update.delivery ?? row.delivery,
        encodeJson(payload) ?? "{}",
        now,
        update.id,
        input.sessionID,
      );
    }
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

/** 已存在的 promotion 事实；调用方据此复用原 message，而不是再造一条 user turn。 */
export interface PromotedSessionInputFact {
  messageID: string;
  promotedSequence: number | null;
}

/**
 * promotion 幂等守卫：同一账本行只允许被提升一次。
 *
 * 两个并发 resume、两个 UI 窗口或一次 lost-ACK 重试都可能在同一个 admitted 行上
 * 再次调用 promotion。旧实现无条件 saveMessage，第二次调用会把同一输入写成第二个
 * user turn（重复执行）。这里在 `begin immediate` 之后先读终态：已 promoted 就回滚
 * 并交出原 message id，由调用方把它当作幂等结果，绝不写第二条消息。
 */
function readPromotedFact(
  db: DatabaseSync,
  id: string,
  sessionID: SessionId,
): PromotedSessionInputFact | null {
  const row = db
    .prepare(
      `
        select status, promoted_message_id, promoted_sequence
        from session_input
        where id = ? and session_id = ?
        `,
    )
    .get(id, sessionID) as
    | { promoted_message_id: string | null; promoted_sequence: number | null; status: string }
    | undefined;
  if (!row || row.status !== "promoted" || !row.promoted_message_id) return null;
  return { messageID: row.promoted_message_id, promotedSequence: row.promoted_sequence };
}

export async function promoteSessionInput(
  db: DatabaseSync,
  input: {
    id: string;
    sessionID: SessionId;
    message: MessageInfo;
    parts: MessagePart[];
  },
): Promise<PromotedSessionInputFact> {
  const now = Date.now();
  db.exec("begin immediate");
  try {
    const alreadyPromoted = readPromotedFact(db, input.id, input.sessionID);
    if (alreadyPromoted) {
      // 已提交过的 promotion 是终态；本次事务不写任何消息/part，直接幂等返回。
      db.exec("rollback");
      return alreadyPromoted;
    }
    await saveMessage(db, input.message);
    for (const part of input.parts) {
      await savePart(db, part);
    }
    const refs =
      input.message.metadata && typeof input.message.metadata === "object"
        ? (input.message.metadata as Record<string, unknown>).inputIntent &&
          typeof (input.message.metadata as Record<string, unknown>).inputIntent === "object"
          ? (
              (input.message.metadata as Record<string, unknown>).inputIntent as Record<
                string,
                unknown
              >
            ).sharedContextRefs
          : undefined
        : undefined;
    if (Array.isArray(refs)) {
      for (const ref of refs) {
        if (
          !ref ||
          typeof ref !== "object" ||
          (ref as Record<string, unknown>).kind !== "shared_context_import"
        )
          continue;
        const contextId = (ref as Record<string, unknown>).context_id;
        if (typeof contextId !== "string") continue;
        const entry = sessionEntryRepository
          .sessionEntries(db, { sessionID: input.sessionID, type: "v4/shared_context_import" })
          .find((candidate) => {
            const data = candidate.data;
            return Boolean(
              data &&
              typeof data === "object" &&
              !Array.isArray(data) &&
              (data as Record<string, unknown>).contextId === contextId,
            );
          });
        if (!entry) throw new Error("shared context import is missing");
        const data = entry.data as Record<string, unknown>;
        if (!["pending", "reserved"].includes(String(data.status))) {
          throw new Error("shared context import is no longer attachable");
        }
        sessionEntryRepository.saveSessionEntry(db, {
          ...entry,
          time: { ...entry.time, updated: now },
          data: { ...data, status: "attached", attachedMessageId: String(input.message.id) },
        });
        const contextMessage = (
          await readMessages(db, {
            sessionID: input.sessionID,
          })
        ).find((candidate) => {
          const metadata = candidate.info.metadata;
          return Boolean(
            metadata &&
            typeof metadata === "object" &&
            (metadata as Record<string, unknown>).contextId === contextId,
          );
        });
        if (contextMessage) {
          await saveMessage(db, {
            ...contextMessage.info,
            metadata: {
              ...contextMessage.info.metadata,
              sharedContextStatus: "attached",
            },
          });
        }
      }
    }
    db.prepare(
      `
        update session_input
        set status = 'promoted',
            promoted_message_id = ?,
            promoted_sequence = (
              select coalesce(max(promoted_sequence), -1) + 1
              from session_input
              where session_id = ?
            ),
            time_updated = ?
        where id = ? and session_id = ? and status = 'admitted'
        `,
    ).run(String(input.message.id), input.sessionID, now, input.id, input.sessionID);
    // 守卫与写入必须同事务：读到的 admitted 若在 commit 前被别的连接改掉，
    // 这里的 changes=0 就是权威信号，回滚而不是留下一条无账本的 user turn。
    const promoted = db.prepare("select changes() as n").get() as { n: number } | undefined;
    if ((promoted?.n ?? 0) === 0) {
      db.exec("rollback");
      const fact = readPromotedFact(db, input.id, input.sessionID);
      if (fact) return fact;
      throw new SessionInputNotPromotableError(input.id);
    }
    const sequence = db
      .prepare("select promoted_sequence from session_input where id = ? and session_id = ?")
      .get(input.id, input.sessionID) as { promoted_sequence: number | null } | undefined;
    db.exec("commit");
    return {
      messageID: String(input.message.id),
      promotedSequence: sequence?.promoted_sequence ?? null,
    };
  } catch (error) {
    // 上面两个分支已经 rollback；对已结束的事务再 rollback 会抛 "no transaction is
    // active"，把真正的失败原因盖成语法噪音。只在事务仍活跃时回滚。
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
}

export async function markSessionInputPromoted(
  db: DatabaseSync,
  input: { id: string; sessionID: SessionId; promotedMessageID: string },
): Promise<void> {
  db.prepare(
    `
      update session_input
      set status = 'promoted',
          promoted_message_id = ?,
          promoted_sequence = (
            select coalesce(max(promoted_sequence), -1) + 1
            from session_input
            where session_id = ?
          ),
          time_updated = ?
      where id = ? and session_id = ? and status = 'admitted'
      `,
  ).run(input.promotedMessageID, input.sessionID, Date.now(), input.id, input.sessionID);
}

export async function settleSessionInput(
  db: DatabaseSync,
  input: {
    id: string;
    sessionID: SessionId;
    status: "cancelled" | "discarded" | "failed";
    reason?: string;
  },
): Promise<void> {
  // 只收口未终态的记录：promoted 后到达的迟到 discard 不得回退状态。
  db.prepare(
    `
      update session_input
      set status = ?, status_reason = ?, time_updated = ?
      where id = ? and session_id = ? and status = 'admitted'
      `,
  ).run(input.status, input.reason ?? null, Date.now(), input.id, input.sessionID);
}

export async function listSessionInputs(
  db: DatabaseSync,
  input: { sessionID: SessionId; status?: SessionInputStatus },
): Promise<SessionInputRecord[]> {
  const rows = (input.status
    ? db
        .prepare(
          `
            select * from session_input
            where session_id = ? and status = ?
            order by admitted_sequence
            `,
        )
        .all(input.sessionID, input.status)
    : db
        .prepare(
          `
            select * from session_input
            where session_id = ?
            order by admitted_sequence
            `,
        )
        .all(input.sessionID)) as unknown as SessionInputRow[];
  return rows.map(decodeSessionInputRow);
}

export async function getSessionInputById(
  db: DatabaseSync,
  id: string,
): Promise<SessionInputRecord | null> {
  const row = db.prepare("select * from session_input where id = ?").get(id) as
    | SessionInputRow
    | undefined;
  return row ? decodeSessionInputRow(row) : null;
}

/** 一次历史丢弃的只读事实；不含任何执行或写入能力。 */
export type { DiscardedSessionInputFinding };

/**
 * T-419 Workstream F: 找出旧版本 resume 扫掉的队列输入（`discarded` +
 * `session_resumed`）。这是**只读发现**：不恢复、不改状态、不派发。
 *
 * 旧版 `discardPersistedPendingSteerInputs` 把 admitted 行翻成 discarded，之后
 * 这些输入既不在队列投影里、也不会被任何恢复路径看到，用户以为「排队的消息没发
 * 出去就没了」。断言的顺序必须是先能看见，再由用户显式决定是否恢复。
 *
 * `sessionID` 缺省时跨全部 session 扫描；`limit` 只为 UI 分页，不影响判定。
 */
export async function findDiscardedSessionInputs(
  db: DatabaseSync,
  input: { sessionID?: SessionId; limit?: number } = {},
): Promise<DiscardedSessionInputFinding[]> {
  const rows = (
    input.sessionID
      ? db
          .prepare(
            `select * from session_input
              where session_id = ? and status = 'discarded' and status_reason = 'session_resumed'
              order by session_id, admitted_sequence
              limit ?`,
          )
          .all(input.sessionID, input.limit ?? 500)
      : db
          .prepare(
            `select * from session_input
              where status = 'discarded' and status_reason = 'session_resumed'
              order by session_id, admitted_sequence
              limit ?`,
          )
          .all(input.limit ?? 500)
  ) as unknown as SessionInputRow[];
  return rows.map((row) => {
    const record = decodeSessionInputRow(row);
    // promotion 是否存在决定这条历史行是否真的「丢了」：已写进 transcript 的
    // 输入不能当成待恢复队列项再跑一遍。
    const promoted = db
      .prepare(
        `select 1 as present from session_input
          where session_id = ? and status = 'promoted' and id = ?
          limit 1`,
      )
      .get(record.sessionID, record.id) as { present: number } | undefined;
    return { record, promotedMessageExists: Boolean(promoted) };
  });
}

function decodeSessionInputRow(row: SessionInputRow): SessionInputRecord {
  const payload = decodePayload(row.payload);
  return {
    id: row.id,
    sessionID: row.session_id as SessionId,
    kind: row.kind,
    delivery:
      row.delivery === "startNow" || row.delivery === "guide" || row.delivery === "queue"
        ? row.delivery
        : "queue",
    payload,
    admittedSequence: row.admitted_sequence,
    ...(row.promoted_sequence !== null ? { promotedSequence: row.promoted_sequence } : {}),
    ...(row.promoted_message_id !== null
      ? { promotedMessageID: row.promoted_message_id as SessionInputRecord["promotedMessageID"] }
      : {}),
    status: (["admitted", "promoted", "cancelled", "discarded", "failed"].includes(row.status)
      ? row.status
      : "admitted") as SessionInputStatus,
    ...(row.status_reason !== null ? { statusReason: row.status_reason } : {}),
    time: { created: row.time_created, updated: row.time_updated },
  };
}
