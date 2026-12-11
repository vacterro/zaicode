import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLEAR_ADMIT_DEADLINE_MS,
  CLEAR_CLAIM_DEADLINE_MS,
  CLEAR_VERIFY_DEADLINE_MS,
  expireClearOperations,
  isZaicodeClearInFlight,
  isZaicodeClearProjectionVerified,
  useZaicodeClearSession,
  zaicodeClearFailureCopy,
  type ZaicodeClearOperation,
} from "../src/zaicode/zaicodeClearSession.js";

/**
 * T-562 (SRC-401): CLEAR must answer the click immediately while staying
 * technically truthful.
 *
 * The pre-fix shape was ONE shared request slot: every click replaced the
 * previous request, a click for a session no pane showed waited forever, and
 * the strip had no phase to show. These tests run the real operation registry
 * and drive it the way the pane does (claim -> dispatch ACK -> projection), so
 * the delivery contract is checked where it lives. The last test is the
 * known-bad control: it reproduces the old single slot and shows it loses the
 * click, which is the defect this file exists for.
 */

const store = () => useZaicodeClearSession.getState();

function reset() {
  store().reset();
}

const projection = (revision: number, totalCount: number) => ({ revision, totalCount });

test("a click is visible before the Host answers", () => {
  reset();
  const operationId = store().clear("s1");
  const operation = store().operations.s1;
  assert.equal(operation?.operationId, operationId);
  assert.equal(operation?.phase, "requested");
  assert.equal(isZaicodeClearInFlight(operation), true);
  reset();
});

test("ten fast clicks are one operation, and one new click after it is a new operation", () => {
  reset();
  const ids = new Set<string>();
  for (let click = 0; click < 10; click += 1) ids.add(store().clear("s1"));
  assert.equal(ids.size, 1, "repeated clicks must join the live operation");
  assert.equal(Object.keys(store().operations).length, 1, "no second record for the same session");

  const claimed = store().claim("s1");
  assert.ok(claimed);
  store().settle("s1", claimed.operationId, "verified");
  assert.equal(isZaicodeClearInFlight(store().operations.s1), false);
  assert.notEqual(store().clear("s1"), claimed.operationId, "a settled session accepts a new click");
  reset();
});

test("only one pane can claim the operation, so the command is not dispatched twice", () => {
  reset();
  store().clear("s1");
  const first = store().claim("s1");
  const second = store().claim("s1");
  assert.ok(first);
  assert.equal(second, null);
  assert.equal(store().operations.s1?.phase, "admitted");
  reset();
});

test("a click never follows the operator into another session", () => {
  reset();
  const operationId = store().clear("s1");
  assert.equal(store().claim("s2"), null, "the other pane has nothing to claim");
  assert.equal(store().operations.s1?.operationId, operationId);
  assert.equal(store().operations.s2, undefined);
  reset();
});

test("Shift+START keeps its follow-up on the same operation instead of queuing a second wipe", () => {
  reset();
  const operationId = store().clear("s1");
  assert.equal(store().clear("s1", "/goal cc all"), operationId);
  assert.equal(store().operations.s1?.after, "/goal cc all");
  assert.equal(Object.keys(store().operations).length, 1);
  reset();
});

test("a rejected command frees the button and quotes the Host", () => {
  reset();
  store().clear("s1");
  const claimed = store().claim("s1");
  assert.ok(claimed);
  store().settle("s1", claimed.operationId, "failed", {
    reason: "rejected",
    detail: "fault.session.readOnly",
  });
  const operation = store().operations.s1;
  assert.equal(operation?.phase, "failed");
  assert.equal(isZaicodeClearInFlight(operation), false, "the operator can press CLEAR again");
  const copy = zaicodeClearFailureCopy(operation as ZaicodeClearOperation);
  assert.match(copy, /refused the command/);
  assert.match(copy, /fault\.session\.readOnly/);
  assert.match(copy, /press CLEAR again/);
  reset();
});

test("a click nobody claims fails inside the claim deadline instead of waiting forever", () => {
  reset();
  store().clear("s1", "/goal cc all");
  const requestedAt = store().operations.s1?.requestedAt ?? 0;
  expireClearOperations(requestedAt + CLEAR_CLAIM_DEADLINE_MS - 1);
  assert.equal(store().operations.s1?.phase, "requested", "the deadline is not premature");
  expireClearOperations(requestedAt + CLEAR_CLAIM_DEADLINE_MS);
  assert.equal(store().operations.s1?.phase, "failed");
  assert.equal(store().operations.s1?.reason, "unclaimed");
  assert.match(zaicodeClearFailureCopy(store().operations.s1 as ZaicodeClearOperation), /no open pane/);
  reset();
});

test("an accepted command that is never confirmed fails at the verify deadline", () => {
  reset();
  store().clear("s1");
  const claimed = store().claim("s1");
  assert.ok(claimed);
  store().settle("s1", claimed.operationId, "clearing", { projectionRevisionAtDispatch: 4 });
  const requestedAt = store().operations.s1?.requestedAt ?? 0;
  expireClearOperations(requestedAt + CLEAR_VERIFY_DEADLINE_MS);
  assert.equal(store().operations.s1?.phase, "failed");
  assert.equal(store().operations.s1?.reason, "verifyTimeout");
  reset();
});

test("verification needs a NEWER projection that holds no rows", () => {
  reset();
  const operation: ZaicodeClearOperation = {
    operationId: "clear-x",
    sessionId: "s1",
    phase: "clearing",
    requestedAt: 0,
    projectionRevisionAtDispatch: 7,
  };
  assert.equal(
    isZaicodeClearProjectionVerified(operation, projection(7, 0)),
    false,
    "the revision the pane dispatched against is still the old history",
  );
  assert.equal(isZaicodeClearProjectionVerified(operation, projection(9, 12)), false, "rows remain");
  assert.equal(isZaicodeClearProjectionVerified(operation, projection(8, 0)), true);
  assert.equal(isZaicodeClearProjectionVerified(operation, null), false, "no projection proves nothing");
  reset();
});

test("a stale settle from an older operation cannot overwrite the one on screen", () => {
  reset();
  const oldId = store().clear("s1");
  const claimed = store().claim("s1");
  assert.ok(claimed);
  store().settle("s1", claimed.operationId, "clearing");
  store().settle("s1", oldId === claimed.operationId ? "clear-stale" : oldId, "verified");
  assert.equal(store().operations.s1?.phase, "clearing");
  reset();
});

// ── T-562 C1: admitted 阶段有界 ────────────────────────────────────────────
// 缺陷：expireClearOperations 只处理 requested 与 clearing。认领之后命令 Promise
// 永不 settle 时，操作永远停在 admitted，CLEAR 按钮永久禁用且没有任何结论。
test("C1: an admitted command that never settles fails at the admit deadline", () => {
  reset();
  store().clear("s1");
  const claimed = store().claim("s1");
  assert.ok(claimed);
  const requestedAt = store().operations.s1?.requestedAt ?? 0;

  expireClearOperations(requestedAt + CLEAR_ADMIT_DEADLINE_MS - 1);
  assert.equal(store().operations.s1?.phase, "admitted", "waiting is still legitimate just before the deadline");

  expireClearOperations(requestedAt + CLEAR_ADMIT_DEADLINE_MS);
  assert.equal(store().operations.s1?.phase, "failed");
  assert.equal(store().operations.s1?.reason, "unacknowledged");
  assert.equal(
    isZaicodeClearInFlight(store().operations.s1),
    false,
    "the operator must get the button back instead of a permanently disabled CLEAR",
  );
  const copy = zaicodeClearFailureCopy(store().operations.s1 as ZaicodeClearOperation);
  assert.match(copy, /never acknowledged/);
  assert.doesNotMatch(copy, /never confirmed the empty conversation/, "admission is not verification");
  reset();
});

test("C1: a late ACK corrects an unacknowledged verdict instead of leaving a false failure", () => {
  reset();
  store().clear("s1");
  const claimed = store().claim("s1");
  assert.ok(claimed);
  const requestedAt = store().operations.s1?.requestedAt ?? 0;
  expireClearOperations(requestedAt + CLEAR_ADMIT_DEADLINE_MS);
  assert.equal(store().operations.s1?.reason, "unacknowledged");

  // ACK 迟到但真实：把它当成受理，继续等权威投影，而不是断言失败。
  store().settle("s1", claimed.operationId, "clearing", {
    admittedAt: requestedAt + CLEAR_ADMIT_DEADLINE_MS + 500,
    baselineRevisionAtAdmission: 3,
  });
  assert.equal(store().operations.s1?.phase, "clearing");
  assert.equal(store().operations.s1?.reason, undefined);
  reset();
});

// ── T-562 C2: 确认窗口从受理起算 ──────────────────────────────────────────
// 缺陷：verify 截止时间用 requestedAt。前台抢占 28 秒后才 ACK 时，用户在受理后
// 1 秒就会看到 verifyTimeout，而合法的空投影还在路上。
test("C2: the verify deadline counts from Host acceptance, not from the click", () => {
  reset();
  store().clear("s1");
  const claimed = store().claim("s1");
  assert.ok(claimed);
  const requestedAt = store().operations.s1?.requestedAt ?? 0;
  const admittedAt = requestedAt + 28_000;
  store().settle("s1", claimed.operationId, "clearing", {
    admittedAt,
    projectionRevisionAtDispatch: 11,
  });

  // 旧逻辑在这里会立刻判定 verifyTimeout。
  expireClearOperations(requestedAt + CLEAR_VERIFY_DEADLINE_MS);
  assert.equal(store().operations.s1?.phase, "clearing", "acceptance restarts the confirmation window");

  expireClearOperations(admittedAt + CLEAR_VERIFY_DEADLINE_MS - 1);
  assert.equal(store().operations.s1?.phase, "clearing");
  expireClearOperations(admittedAt + CLEAR_VERIFY_DEADLINE_MS);
  assert.equal(store().operations.s1?.phase, "failed");
  assert.equal(store().operations.s1?.reason, "verifyTimeout");
  reset();
});

// ── T-562 C3: 无基线不得接受空投影 ────────────────────────────────────────
// 缺陷：projectionRevisionAtDispatch 缺失时跳过 revision 比较，任何零行投影都算
// 「清空成功」——那可能只是 CLEAR 之前的空会话状态。
test("C3: without a trustworthy baseline an empty projection proves nothing", () => {
  reset();
  const noBaseline: ZaicodeClearOperation = {
    operationId: "clear-nobaseline",
    sessionId: "s1",
    phase: "clearing",
    requestedAt: 0,
  };
  assert.equal(isZaicodeClearProjectionVerified(noBaseline, projection(1, 0)), false);
  assert.equal(isZaicodeClearProjectionVerified(noBaseline, projection(99, 0)), false);

  const admissionBaseline: ZaicodeClearOperation = {
    ...noBaseline,
    baselineRevisionAtAdmission: 5,
  };
  assert.equal(
    isZaicodeClearProjectionVerified(admissionBaseline, projection(5, 0)),
    false,
    "the revision the Host decided on is still the pre-clear state",
  );
  assert.equal(isZaicodeClearProjectionVerified(admissionBaseline, projection(6, 0)), true);

  const dispatchBaseline: ZaicodeClearOperation = {
    ...noBaseline,
    projectionRevisionAtDispatch: 2,
    baselineRevisionAtAdmission: 5,
  };
  assert.equal(
    isZaicodeClearProjectionVerified(dispatchBaseline, projection(3, 0)),
    true,
    "the dispatch baseline is the one the pane actually saw",
  );
  reset();
});

// ── T-562 C4: 认领后到达的 Shift+START 不能丢 ──────────────────────────────
// 缺陷：noop 分支读 claim() 时的 claimed.after；认领之后写入的 after 会被忽略。
test("C4: a Shift+START follow-up written after the claim survives a noop ACK (both orders)", () => {
  for (const order of ["clear-then-after", "after-then-clear"] as const) {
    reset();
    if (order === "clear-then-after") {
      store().clear("s1");
      store().clear("s1", "/goal cc all");
    } else {
      store().clear("s1", "/goal cc all");
      store().clear("s1");
    }
    const claimed = store().claim("s1");
    assert.ok(claimed);
    // 认领之后、ACK 之前，操作员再按一次 Shift+START。
    store().clear("s1", "/goal cc all");
    const live = useZaicodeClearSession.getState().operations.s1;
    assert.equal(Object.keys(useZaicodeClearSession.getState().operations).length, 1, order);
    assert.equal(live?.after, "/goal cc all", `${order}: the follow-up must live on the in-flight record`);
    assert.equal(live?.operationId, claimed.operationId, `${order}: no second operation`);
  }
  reset();
});

test("control: the single request slot CLEAR used to have loses the second click", () => {
  // Known-bad control, the pre-fix subject (zaicodeSaipen.ts @ HEAD before T-562):
  // one shared request, replaced by every click, with no phase and no deadline.
  interface LegacyRequest {
    id: number;
    sessionId: string;
    after?: string;
  }
  const legacy: { request: LegacyRequest | null } = { request: null };
  const legacyClear = (sessionId: string, after?: string) => {
    legacy.request = { id: (legacy.request?.id ?? 0) + 1, sessionId, after };
  };

  legacyClear("s1");
  const first = legacy.request?.id;
  legacyClear("s2");
  assert.notEqual(legacy.request?.id, first, "the old slot replaced the click");
  assert.equal(legacy.request?.sessionId, "s2", "and the first session never saw its CLEAR");

  // The fixed registry keeps both sessions apart and gives each its own phase.
  reset();
  const s1 = store().clear("s1");
  const s2 = store().clear("s2");
  assert.notEqual(s1, s2);
  assert.equal(store().operations.s1?.phase, "requested");
  assert.equal(store().operations.s2?.phase, "requested");
  reset();
});
