import assert from "node:assert/strict";
import test from "node:test";
import type { TodoItem } from "@zcode/contracts";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";
import {
  buildTodoReminderBody,
  todoReminderListChanged,
} from "../src/runtime/helpers/runtime-reminders.js";

const todos: TodoItem[] = [
  { content: "T-2328 verify broker MAC", status: "in_progress", priority: "high" },
  { content: "T-2328 close ticket", status: "pending", priority: "medium" },
];

function reminderEntry(body: string): RuntimeMessageEntry {
  return {
    kind: "message",
    message: { role: "user", content: body },
    metadata: { source: "todo_reminder" },
  } as unknown as RuntimeMessageEntry;
}

test("XXVII §6: an unchanged TODO list is not retransmitted", () => {
  assert.equal(todoReminderListChanged([], todos), true, "the first reminder carries the list");

  const withList = buildTodoReminderBody(todos, true);
  assert.match(withList, /Here are the existing contents of your todo list:/);
  assert.match(withList, /1\. \[in_progress\] T-2328 verify broker MAC/);
  assert.equal(todoReminderListChanged([reminderEntry(withList)], todos), false);

  const withoutList = buildTodoReminderBody(todos, false);
  assert.doesNotMatch(withoutList, /Here are the existing contents of your todo list:/);
  assert.match(withoutList, /<!-- todo-revision: [0-9a-f]{64} -->/);
  assert.equal(
    todoReminderListChanged([reminderEntry(withoutList)], todos),
    false,
    "a revision-marked list-less reminder still proves the list is unchanged",
  );
});

test("XXVII §6: a changed list is sent again with its new revision", () => {
  const previous = buildTodoReminderBody(todos, true);
  const changed: TodoItem[] = [
    ...todos,
    { content: "T-2328 update coverage", status: "pending", priority: "low" },
  ];
  assert.equal(todoReminderListChanged([reminderEntry(previous)], changed), true);
  const next = buildTodoReminderBody(changed, true);
  assert.match(next, /3\. \[pending\] T-2328 update coverage/);
  assert.equal(todoReminderListChanged([reminderEntry(next)], changed), false);
});
