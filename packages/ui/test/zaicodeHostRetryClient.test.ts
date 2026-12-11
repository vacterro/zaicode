import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelZaicodeHostRetryEpisode,
  claimZaicodeHostRetryEpisode,
  reportZaicodeHostRetryFailure,
  subscribeZaicodeHostRetryDue,
  zaicodeHostRetryEpisodeId,
  zaicodeHostRetrySchedulingAvailable,
} from "../src/zaicode/zaicodeHostRetryClient.js";
import type { ZaicodeHostRetryEpisode } from "@zcode/shared";

/**
 * SRC-372/T-520 P0-D: the renderer must not own retry deadlines when the Host
 * offers a scheduler. This is the projection layer the AutoRetry hook calls:
 * capability detection, report, due subscription, claim and cancel.
 */

const EPISODE: ZaicodeHostRetryEpisode = {
  episodeId: "proj\u0000sess\u0000episode",
  projectKey: "proj",
  sessionId: "sess",
  commandId: "episode",
  attempts: 1,
  nextAt: 2_000,
  reason: "provider timeout",
  failureKind: "transient",
  retryAfterMs: null,
  maxAttempts: 8,
  status: "scheduled",
  ownerId: null,
  createdAt: 1_000,
  updatedAt: 1_000,
  lastFailureAt: 1_000,
};

function installShell(shell: Record<string, unknown> | null): void {
  if (shell === null) {
    delete (globalThis as { window?: unknown }).window;
    return;
  }
  (globalThis as { window?: { zcode?: Record<string, unknown> } }).window = { zcode: shell };
}

test("without a desktop Host the renderer keeps the supported local timer", (t) => {
  t.after(() => installShell(null));
  installShell(null);
  assert.equal(zaicodeHostRetrySchedulingAvailable(), false);

  installShell({ openExternal: async () => undefined });
  assert.equal(zaicodeHostRetrySchedulingAvailable(), false, "an old preload is not a scheduler");
});

test("the Host episode id is stable for one session episode", () => {
  assert.equal(
    zaicodeHostRetryEpisodeId("proj", "sess", "episode"),
    zaicodeHostRetryEpisodeId("proj", "sess", "episode"),
  );
  assert.notEqual(
    zaicodeHostRetryEpisodeId("proj", "sess", "episode"),
    zaicodeHostRetryEpisodeId("proj", "sess", "episode-2"),
  );
});

test("a failure is reported to the Host and its deadline is used", async (t) => {
  const reports: unknown[] = [];
  t.after(() => installShell(null));
  installShell({
    reportHostRetryFailure: async (report: unknown) => {
      reports.push(report);
      return { episode: EPISODE, repeated: false };
    },
    claimHostRetryEpisode: async () => EPISODE,
    onHostRetryDue: () => () => {},
  });

  assert.equal(zaicodeHostRetrySchedulingAvailable(), true);
  const scheduled = await reportZaicodeHostRetryFailure({
    projectKey: "proj",
    sessionId: "sess",
    commandId: "episode",
    reason: "provider timeout",
    failureKind: "transient",
    retryAfterMs: 5_000,
  });

  assert.equal(scheduled?.episode.nextAt, 2_000, "the Host deadline wins");
  assert.equal(reports.length, 1);
});

test("a due episode is dispatched only after the Host grants the claim", async (t) => {
  let claimed = 0;
  let refused = 0;
  t.after(() => installShell(null));
  installShell({
    reportHostRetryFailure: async () => ({ episode: EPISODE, repeated: false }),
    claimHostRetryEpisode: async () => {
      if (claimed === 0) {
        claimed += 1;
        return EPISODE;
      }
      refused += 1;
      throw new Error("RETRY_CLAIMED_BY_OTHER_OWNER: another renderer claimed this retry");
    },
    onHostRetryDue: () => () => {},
  });

  assert.equal(await claimZaicodeHostRetryEpisode(EPISODE.episodeId), true);
  assert.equal(await claimZaicodeHostRetryEpisode(EPISODE.episodeId), false);
  assert.equal(claimed, 1);
  assert.equal(refused, 1, "a second window cannot dispatch the same due retry");
});

test("a stop cancels the Host episode so it cannot fire later", async (t) => {
  const cancelled: string[] = [];
  t.after(() => installShell(null));
  installShell({
    reportHostRetryFailure: async () => ({ episode: EPISODE, repeated: false }),
    claimHostRetryEpisode: async () => EPISODE,
    cancelHostRetryEpisode: async ({ episodeId }: { episodeId: string }) => {
      cancelled.push(episodeId);
      return EPISODE;
    },
    onHostRetryDue: () => () => {},
  });

  await cancelZaicodeHostRetryEpisode(EPISODE.episodeId);
  assert.deepEqual(cancelled, [EPISODE.episodeId]);
});

test("due events reach the renderer as a projection only", (t) => {
  let delivered = 0;
  let unsubscribe: () => void = () => {};
  t.after(() => {
    unsubscribe();
    installShell(null);
  });
  installShell({
    reportHostRetryFailure: async () => ({ episode: EPISODE, repeated: false }),
    claimHostRetryEpisode: async () => EPISODE,
    onHostRetryDue: (callback: (episode: ZaicodeHostRetryEpisode) => void) => {
      delivered += 1;
      callback(EPISODE);
      return () => {
        delivered -= 1;
      };
    },
  });

  unsubscribe = subscribeZaicodeHostRetryDue(() => {});
  assert.equal(delivered, 1);
  unsubscribe();
  assert.equal(delivered, 0);
});
