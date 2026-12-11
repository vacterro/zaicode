/**
 * 达到自动化创建上限时给用户的唯一说明文案。按用户输入语言选择，
 * 这样 model step 里只保留一次纯文本兜底，不携带额外分支。
 */
export function buildAutomationCreateLimitFallback(input: string): string {
  if (/\p{Script=Han}/u.test(input)) {
    return "定时任务已达到 20 个上限，本次未创建。请前往“自动化”手动删除一个已有任务后重试。";
  }
  return "The limit of 20 scheduled tasks has been reached, so no task was created. Manually delete an existing task on the Automations page, then try again.";
}
