import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskTitleOverflowText } from "../src/components/TaskTitleOverflowText.js";

/**
 * T-826: a session title a few pixels too wide for its row was drawn as a bare "…". The title sits
 * in one inline-flex track, and `text-overflow: ellipsis` replaces an atomic inline as a whole.
 */
test("a title that overflows is clipped and faded, never replaced by dots", () => {
  const html = renderToStaticMarkup(
    createElement(
      TaskTitleOverflowText,
      { className: "min-w-0 flex-1 truncate text-ui-base" },
      "PHASE SCOUT T-802",
    ),
  );
  const classes = /class="([^"]*)"/.exec(html)![1]!.split(" ");
  assert.ok(classes.includes("text-clip"));
  assert.ok(!classes.includes("truncate") && !classes.includes("text-ellipsis"));
  assert.ok(
    classes.includes("text-ui-base") &&
      classes.includes("overflow-hidden") &&
      classes.includes("whitespace-nowrap"),
  );
  assert.ok(html.includes("PHASE SCOUT T-802"));
});
