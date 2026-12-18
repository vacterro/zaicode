/**
 * T52: the recovery ledger of a queue job (failure signatures, strategy, verified progress)
 * lives on its own row. A claim clears the run's error, so without it a new run could not
 * know how the runs before it ended. An older build reads rows by name and ignores the column.
 */
export const ZAICODE_JOB_RECOVERY_MIGRATION_SQL = `
  ALTER TABLE zaicode_jobs ADD COLUMN recovery_json TEXT;
`;
