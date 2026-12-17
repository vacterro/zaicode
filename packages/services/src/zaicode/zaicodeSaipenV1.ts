/**
 * SAIPEN 0.x snapshot reader: schema `saipen.v1`. The reader lives in
 * `@zcode/shared/node` so the CLI host and these services share one
 * implementation; this module keeps the services import path.
 */
export {
  SAIPEN_V1_SCHEMA,
  decideSaipenV1,
  parseSaipenV1,
  saipenV1Next,
  saipenV1ObjectiveLine,
  type SaipenV1Checkpoint,
  type SaipenV1Decision,
  type SaipenV1DecisionKind,
  type SaipenV1Goal,
  type SaipenV1MemoryEntry,
  type SaipenV1ParseResult,
  type SaipenV1Snapshot,
  type SaipenV1Task,
} from "@zcode/shared";
export {
  hasSaipen0Store,
  readSaipenV1,
  resolveSaipen0Executable,
  resolveSaipenUserHome,
  type SaipenV1ReadOptions,
  type SaipenV1ReadResult,
} from "@zcode/shared/node";
