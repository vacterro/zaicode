import type { AppSettings } from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface ISettingService {
  get(): Promise<AppSettings>;
  update(
    patch: Partial<AppSettings>,
    expectedAccountSettings?: Pick<
      AppSettings,
      "providerFamilyDomain" | "providerFamilyConnectionSelections"
    >,
  ): Promise<void>;
  /** Change the data base directory: copy data from old → new location, then persist the setting. */
  updateDataBaseDir(newDir: string | undefined): Promise<void>;
  /** Change the SQLite sessions storage directory (e.g. another drive): validate, optionally copy db.sqlite, and persist. */
  updateSessionsStorageDir(
    newDir: string | undefined,
    options?: { copyExisting?: boolean },
  ): Promise<{ targetDbPath: string; copied: boolean; reusedExisting: boolean }>;
  /**
   * Change the agent inkwell (scratch/temp root agents write into): validate,
   * create the folder and persist. Empty restores the default under the
   * system temp directory.
   */
  updateInkwellDir(
    newDir: string | undefined,
  ): Promise<{ dir: string; created: boolean }>;
  ensureDefaultProject(homedir: string): Promise<{ path: string; created: boolean }>;
}

export const ISettingService = createServiceDescriptor<ISettingService>(ServiceChannels.Setting);
