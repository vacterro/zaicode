/**
 * Leaving a workspace must free its agent runtime unless something is really
 * running there.
 *
 * The regression: the release guard kept the runtime whenever a task was
 * selected, so a workspace with a finished task pinned its `app-server` (and the
 * MCP children under it) for the rest of the app session. Fifteen visited
 * workspaces held ~5 GB while nothing was producing. These cases pin the part
 * that decides, DOM-free.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { workspaceRuntimeHasLiveWork } from "@/lib/workspaceRuntimeRelease.js";

const idleDraft = { status: "idle" as const, error: null };
const idleTaskRuntime = {
  status: "completed",
  error: null,
  contextWindow: null,
  usage: null,
  apiRetry: null,
  backgroundTaskControls: [],
};

test("a selected but finished task does not pin the runtime", () => {
  assert.equal(
    workspaceRuntimeHasLiveWork({
      activeTaskId: "task-1",
      draftRuntime: idleDraft,
      taskRuntimeByTaskId: { "task-1": idleTaskRuntime },
    }),
    false,
  );
});

test("a streaming task anywhere in the workspace pins the runtime", () => {
  assert.equal(
    workspaceRuntimeHasLiveWork({
      activeTaskId: "task-1",
      draftRuntime: idleDraft,
      taskRuntimeByTaskId: {
        "task-1": idleTaskRuntime,
        "task-2": { ...idleTaskRuntime, status: "streaming" },
      },
    }),
    true,
  );
});

test("a restoring or creating task pins the runtime", () => {
  for (const status of ["creating", "restoring"]) {
    assert.equal(
      workspaceRuntimeHasLiveWork({
        activeTaskId: "task-1",
        draftRuntime: idleDraft,
        taskRuntimeByTaskId: { "task-1": { ...idleTaskRuntime, status } },
      }),
      true,
      status,
    );
  }
});

test("a running or pending background job pins the runtime", () => {
  for (const status of ["running", "pending"]) {
    assert.equal(
      workspaceRuntimeHasLiveWork({
        activeTaskId: "task-1",
        draftRuntime: idleDraft,
        taskRuntimeByTaskId: {
          "task-1": {
            ...idleTaskRuntime,
            backgroundTaskControls: [
              { jobId: "job-1", command: "pnpm test", taskKind: "bash", status },
            ],
          },
        },
      }),
      true,
      status,
    );
  }
});

test("a finished background job does not pin the runtime", () => {
  assert.equal(
    workspaceRuntimeHasLiveWork({
      activeTaskId: "task-1",
      draftRuntime: idleDraft,
      taskRuntimeByTaskId: {
        "task-1": {
          ...idleTaskRuntime,
          backgroundTaskControls: [
            { jobId: "job-1", command: "pnpm test", taskKind: "bash", status: "completed" },
          ],
        },
      },
    }),
    false,
  );
});

test("a draft being created pins the runtime; an empty workspace does not", () => {
  assert.equal(
    workspaceRuntimeHasLiveWork({
      activeTaskId: null,
      draftRuntime: { status: "creating", error: null },
      taskRuntimeByTaskId: {},
    }),
    true,
  );
  assert.equal(
    workspaceRuntimeHasLiveWork({
      activeTaskId: null,
      draftRuntime: idleDraft,
      taskRuntimeByTaskId: {},
    }),
    false,
  );
});
