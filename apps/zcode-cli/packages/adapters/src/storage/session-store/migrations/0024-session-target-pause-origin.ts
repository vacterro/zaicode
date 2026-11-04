// T-478：`paused` 一个位同时承载「操作者 Stop」与「运行时 park」，下游无法区分，
// 于是 UI 对一个从未被 stop 的 goal 断言了尚未授予的授权。加一列记来源；历史行留 NULL，
// 读取方把 NULL 当作「未知」，不得据此宣称是操作者停的。
export const SESSION_TARGET_PAUSE_ORIGIN_MIGRATION_SQL = `
  ALTER TABLE session_target ADD COLUMN pause_origin text;
`;
