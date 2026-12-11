/**
 * Desktop main IPC for the Host-owned goal budget ledger (T-661 §12).
 *
 * Two handlers, no timers: the renderer asks for the durable accounting and
 * commits spend through it. A write is acknowledged only when the Host has
 * committed the record, and a refused regression travels back as a coded error
 * so the renderer reports the operator what actually happened instead of
 * assuming its own number won.
 */

import { app, ipcMain } from "electron";
import { join } from "node:path";
import {
  PlatformChannels,
  formatZodError,
  zaicodeHostGoalBudgetReadRequestSchema,
  zaicodeHostGoalBudgetWriteRequestSchema,
} from "@zcode/shared";
import {
  createHostGoalBudgetStore,
  isHostGoalBudgetStoreError,
  type HostGoalBudgetStore,
  type HostGoalBudgetStoreLogger,
} from "./hostGoalBudgetStore.js";

const BUDGET_FILE_NAME = "zaicode-host-goal-budget.json";

export interface RegisterHostGoalBudgetIpcOptions {
  filePath?: string;
  logger?: HostGoalBudgetStoreLogger;
}

function rethrowAsIpcError(error: unknown): never {
  if (isHostGoalBudgetStoreError(error)) {
    throw new Error(`${error.code}: ${error.message}`);
  }
  throw error;
}

export function registerHostGoalBudgetIpc(
  options: RegisterHostGoalBudgetIpcOptions = {},
): HostGoalBudgetStore {
  const store = createHostGoalBudgetStore({
    filePath: options.filePath ?? join(app.getPath("userData"), BUDGET_FILE_NAME),
    ...(options.logger ? { logger: options.logger } : {}),
  });

  ipcMain.handle(PlatformChannels.ReadHostGoalBudget, (_event, payload: unknown) => {
    const parsed = zaicodeHostGoalBudgetReadRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    try {
      return { records: store.read(parsed.data.intentIds) };
    } catch (error) {
      return rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(PlatformChannels.WriteHostGoalBudget, (_event, payload: unknown) => {
    const parsed = zaicodeHostGoalBudgetWriteRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    try {
      return store.write(parsed.data.intentId, parsed.data.record, {
        allowReset: parsed.data.allowReset === true,
      });
    } catch (error) {
      return rethrowAsIpcError(error);
    }
  });

  return store;
}
