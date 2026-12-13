/**
 * `/loop` 面板播种事件：SessionPane 注册的 App 命令 `run()` 派发本事件，
 * ConversationComposer 监听后把 `/loop 2 "` 模板写进编辑器（仅当事件的
 * workspace 与本 composer 匹配、且编辑器为空时）。模板刻意不完整——操作者
 * 补上文本和结尾引号后按普通提交发送，展开发生在 SessionPane 准入层。
 */

export const zaicodeComposerSeedLoopEventName = "zaicode:composer-seed-loop";

export interface ZaicodeComposerSeedLoopDetail {
  workspacePath: string;
  workspaceIdentity: string | null;
  /** What to write instead of the `/loop` template (T-828: `/nighthunt `). */
  seed?: string;
}

export function isZaicodeComposerSeedLoopEvent(
  event: Event,
): event is CustomEvent<ZaicodeComposerSeedLoopDetail> {
  if (event.type !== zaicodeComposerSeedLoopEventName) return false;
  const detail = (event as CustomEvent<unknown>).detail as
    | Partial<ZaicodeComposerSeedLoopDetail>
    | undefined;
  return typeof detail?.workspacePath === "string" && detail.workspacePath.length > 0;
}

export function zaicodeComposerSeedLoopMatches(
  detail: ZaicodeComposerSeedLoopDetail,
  workspacePath: string,
  workspaceIdentity?: string,
): boolean {
  return (
    detail.workspacePath === workspacePath &&
    (detail.workspaceIdentity ?? undefined) === (workspaceIdentity ?? undefined)
  );
}
