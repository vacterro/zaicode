import type { DatabaseStartupErrorCode } from "@zcode/shared";
export type SqliteSessionMigrationErrorKind = DatabaseStartupErrorCode;

export interface SqliteSessionMigrationErrorOptions {
  cause?: unknown;
  dbPath: string;
  kind: SqliteSessionMigrationErrorKind;
  migrationId?: string;
}

export class SqliteSessionMigrationError extends Error {
  readonly dbPath: string;
  readonly kind: SqliteSessionMigrationErrorKind;
  readonly migrationId?: string;

  constructor(message: string, options: SqliteSessionMigrationErrorOptions) {
    super(message, { cause: options.cause });
    this.name = "SqliteSessionMigrationError";
    this.dbPath = options.dbPath;
    this.kind = options.kind;
    this.migrationId = options.migrationId;
  }
}

/**
 * 账本行在 promotion 事务里已不是 admitted，且读不到已提交的 promotion 事实。
 *
 * 只有并发连接在 `begin immediate` 之后改动该行才会发生；调用方必须把它当成
 * “不能安全执行”的硬失败（保留输入、显式报错），而不是默默重投一次模型轮。
 */
export class SessionInputNotPromotableError extends Error {
  readonly sessionInputId: string;

  constructor(sessionInputId: string) {
    super(`session input is no longer promotable: ${sessionInputId}`);
    this.name = "SessionInputNotPromotableError";
    this.sessionInputId = sessionInputId;
  }
}
