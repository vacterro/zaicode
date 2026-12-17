/**
 * Node-only shared utilities.
 *
 * This subpath must not be imported by renderer/browser bundles.
 */
export { acquireFileLock } from "./node/atomicFileLock.js";
export { scanOfficialPluginCacheRoots } from "./node/officialPluginCache.js";
export {
  migrateUserSubagentMarkdown,
  migrateSubagentStateFile,
} from "./node/subagentMarkdownMigration.js";
export {
  atomicWritePrivateTextFile,
  backupCorruptFile,
  withFileLock,
  type SharedFileLockOptions,
} from "./node/privateFilePersistence.js";
export {
  createNodeSelfResourceSampler,
  NODE_SELF_RESOURCE_SAMPLE_INTERVAL_MS,
  type NodeSelfResourceSampler,
  type NodeSelfResourceSamplerOptions,
} from "./node/nodeSelfResourceTelemetry.js";
export {
  authoritativeWorkspaceSourceIdentity,
  collectWorkspaceSourceIdentity,
  workspaceSourceIdentityDigestCacheStats,
  WORKSPACE_SOURCE_ROOTS,
  WORKSPACE_SOURCE_SCOPE_VERSION,
  type WorkspaceSourceIdentity,
  type WorkspaceSourceIdentityOptions,
} from "./node/workspaceSourceIdentity.js";
export { managedSuitePaths, managedSuiteFromEnv } from "./node/zaicodeManagedSuite.js";
export {
  SAIPEN_CANONICAL_STORE,
  SAIPEN_REBIRTH_FORMAT,
  SAIPEN_STORE_FORMAT_MARKER,
  SAIPEN_TRANSITIONAL_STORE,
  isLegacySaipenProject,
  isSaipenUserHome,
  locateSaipenStore,
  nodeSaipenStoreProbe,
  saipenRebirthGoverns,
  saipenStoreLayout,
  saipenStoreProbeFromExists,
  type SaipenLayoutResult,
  type SaipenStoreLayout,
  type SaipenStoreLocation,
  type SaipenStoreOptions,
  type SaipenStoreProbe,
} from "./node/saipenStore.js";
export {
  hasSaipen0Store,
  readSaipenV1,
  resolveSaipen0Executable,
  resolveSaipenUserHome,
  type SaipenV1ReadOptions,
  type SaipenV1ReadResult,
} from "./node/saipenV1Reader.js";
export {
  isManagedSaipenHook,
  SAIPEN_MANAGED_HOOK_EVENTS,
  type SaipenManagedHookCandidate,
  type SaipenManagedHookOptions,
} from "./node/saipenManagedHook.js";
