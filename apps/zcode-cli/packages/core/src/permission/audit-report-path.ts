// ============================================================
// A3 audit report path - 「这次写入是不是审计 wave 自己的报告」的纯判定
// ============================================================
//
// 审计 agent 是只读的：它不改项目代码，所以它以 plan 模式运行。但每个 wave 的产出
// 恰恰是一个文件——报告本身。plan 模式拦下一切写入时，wave 的 job 会「成功」结束却
// 什么都没留下，campaign 于是卡在 "the core artifact file is not on disk"，一次审计
// 也完不成。2026-10-24 的真实库正是如此：42 个 campaign 全是 cancelled/blocked、
// 0 个完成的 wave，阻塞原因都一样，而审计会话里确实有过被 mode.plan.nonReadOnly
// 拒掉的 Write。
//
// 所以这里放行的范围窄到不能再窄：
//   - 只有 `Write`（Edit 要求目标已存在，报告是新文件；ApplyPatch/Bash 一次能动多个目标）；
//   - 只有落在审计库根目录下、恰好 `<campaignId>/<文件名>` 这一层；
//   - 文件名必须正是 Quick3 profile 给四个产物的名字（三个 wave + combined）。
// 别的写入仍由原判定处理，项目 deny / ask 规则和 alwaysAsk 也都在这个分支之前。
//
// 与 workflow-draft-path.ts 一样全程不碰文件系统：权限判定必须是纯函数，
// 不能因为一次 stat 失败就把「不放行」错判成「放行」。

import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  ZAICODE_DIRECT_REVIEW_REPORT_SUFFIX,
  isZaicodeProductMode,
} from "@zcode/shared";

/** 审计库目录名，与 services 里 `join(getAppConfigDir(), "zaicode-audits")` 是同一处。 */
export const ZAICODE_AUDIT_STORE_DIRNAME = "zaicode-audits";

/** 命中时给出的规则号。 */
export const AUDIT_REPORT_PREAPPROVED_RULE_ID = "mode.plan.auditReport";

/**
 * 审计库根的绝对路径。
 *
 * 必须和 services 的 `getAppConfigDir()` 算出同一个目录：agent 继承宿主下发的
 * `ZCODE_DATA_BASE_DIR`（自定义数据根时由 main 显式写上，见 desktopRuntimeEnv），
 * 产品身份则来自 `ZCODE_ZAICODE_MODE`（打包版由 main 进程注入）。
 * 任一算错，放行就不成立——报告写不进去，或者更糟，被放到审计库之外去。
 */
export function resolveZaicodAuditStoreRoot(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory?: string,
): string {
  // 与 services/paths.ts 的 getDataBaseDir() 同一条优先级：HOME 优先于 homedir()。
  const dataBaseDir = env.ZCODE_DATA_BASE_DIR?.trim() || env.HOME?.trim() || homeDirectory || homedir();
  const rootName = isZaicodeProductMode() ? ".zaicode" : ".zcode";
  return join(dataBaseDir, rootName, "v2", ZAICODE_AUDIT_STORE_DIRNAME);
}

/** Quick3 的四个产物名去掉 `<Project>` 前缀后的部分。 */
const AUDIT_REPORT_SUFFIXES: readonly string[] = [
  ...ZAICODE_AUDIT_QUICK3_PROFILE.waves.map((wave) => wave.outputFile.replace("<Project>", "")),
  ZAICODE_AUDIT_QUICK3_PROFILE.combinedBasename,
];
const DIRECT_REVIEW_ID = /^direct-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

interface AuditReportWriteInput {
  /** 工具名；只有 `Write` 参与判定。 */
  toolName: string;
  /** 工具输入（尚未按 schema 解析），只取 `file_path`。 */
  input: unknown;
  /** 审计库根目录；空串即不成立。 */
  auditRoot: string;
  /** 会话工作目录；相对路径按它解析，缺席即不成立。 */
  workingDirectory?: string;
  /**
   * T-428: When this session is dispatched for an A3 audit wave, the campaignId
   * it was dispatched for. Used to restrict plan-mode audit report writes to
   * the session's own campaign directory.
   */
  campaignId?: string;
}

/**
 * 这次写入是不是「审计 wave 写自己的报告」。
 *
 * 拒绝的写法与 workflow-draft-path.ts 一致：空值、绝对 `relative`、以 `..` 开头都不算
 * 命中——Windows 上跨盘符时 `relative` 返回的就是绝对路径，只看字符串前缀会漏。
 */
export function isAuditReportWrite(input: AuditReportWriteInput): boolean {
  if (input.toolName !== "Write") return false;
  if (input.auditRoot.length === 0) return false;
  if (typeof input.workingDirectory !== "string" || input.workingDirectory.length === 0) {
    return false;
  }
  if (!input.input || typeof input.input !== "object") return false;
  const filePath = (input.input as Record<string, unknown>).file_path;
  if (typeof filePath !== "string" || filePath.length === 0) return false;

  const resolvedPath = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(input.workingDirectory, filePath);
  const relativePath = relative(input.auditRoot, resolvedPath);
  if (relativePath.length === 0 || isAbsolute(relativePath)) return false;
  if (relativePath.startsWith("..")) return false;

  if (!input.campaignId || typeof input.campaignId !== "string" || input.campaignId.trim().length === 0) {
    return false;
  }

  // 恰好 `<campaignId>/<报告名>`：campaign.json、batches/*.json、更深一层都不算。
  const segments = relativePath.split(/[\\/]+/u);
  if (segments.length !== 2) return false;
  if (segments[0] !== input.campaignId.trim()) return false;
  const filename = basename(resolvedPath);
  if (DIRECT_REVIEW_ID.test(segments[0])) {
    return filename.length > ZAICODE_DIRECT_REVIEW_REPORT_SUFFIX.length &&
      filename.endsWith(ZAICODE_DIRECT_REVIEW_REPORT_SUFFIX);
  }
  return AUDIT_REPORT_SUFFIXES.some((suffix) => filename.endsWith(suffix));
}
