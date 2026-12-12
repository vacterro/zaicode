import { ZCODE_AGENT_PROVIDER_NOT_READY_CODE } from "@zcode/shared";

type RpcLogLevel = "debug" | "info" | "warn";

/**
 * File reads the renderer polls on a timer: SAIPEN STATE.md every 3 s per
 * project, the subs directory and each OUTBOX.md every 5 s, the host outbox
 * every 5 s. SRC-610:R008 measured ~650 successful calls a minute, each one an
 * info line forwarded from the Host to main and appended to the day log
 * (13.5 MB in 9 h), so their success is debug, like backgroundBashOutputV4.
 */
const POLLED_FILE_READ_OK = /^\[rpc:call\] file\.(?:readTextFile|readdir|stat|exists) OK \(/;
const POLLED_FILE_READ_FAIL = /^\[rpc:call\] file\.(?:readTextFile|readdir|stat|exists) FAIL \(/;

function isEnoent(arg: unknown): boolean {
  if (typeof arg !== "object" || arg === null) return false;
  const code = (arg as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const message = (arg as { message?: unknown }).message;
  return typeof message === "string" && message.startsWith("ENOENT:");
}

/**
 * host 之前把 RPC 日志统一走 error，主日志里看起来像所有 RPC 都失败了。
 * 这里按消息内容做最小分级：FAIL 记 warn，高频输出轮询成功记 debug，其余记 info。
 */
export function resolveRpcLogLevel(message: string, ...args: unknown[]): RpcLogLevel {
  // 后台详情每秒读取一次，成功日志会持续落盘；只降低该查询的成功级别，保留失败诊断。
  if (message.startsWith("[rpc:call] zcode-agent.backgroundBashOutputV4 OK (")) return "debug";
  if (POLLED_FILE_READ_OK.test(message)) return "debug";
  // A polled path that does not exist (a project without .saipen/, without
  // subs/) is the expected answer, not a degradation: it was a warn line with
  // a full stack on every tick. Any other read failure stays a warn.
  if (POLLED_FILE_READ_FAIL.test(message) && args.some(isEnoent)) return "debug";

  // workspace 首次绑定时，provider registry 会在 runtime identity 查询之后同步；
  // 这个明确带错误码的失败是启动握手状态，不是服务降级，避免每个 workspace 都留下一条 warn。
  if (
    message.includes("zcode-session.getWorkspaceRuntimeIdentity FAIL") &&
    args.some(
      (arg) =>
        typeof arg === "object" &&
        arg !== null &&
        "code" in arg &&
        (arg as { code?: unknown }).code === ZCODE_AGENT_PROVIDER_NOT_READY_CODE,
    )
  ) {
    return "info";
  }

  return message.includes(" FAIL ") ? "warn" : "info";
}
