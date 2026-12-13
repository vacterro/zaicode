import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// SRC-083: "remove the text No folder, put the count next to the New folder button, make New
// folder an icon button that is still obvious; remove the empty space, be more compact".

const source = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8").replace(/\r\n/g, "\n");

test("New folder is an icon button that still reads as a button", () => {
  const parts = source("zaicode/ZaicodeProjectFolderParts.tsx");
  const button = /export function ZaicodeNewFolderButton[\s\S]*?\n}\n/.exec(parts)?.[0] ?? "";
  assert.ok(button.length > 0, "the button is still exported");
  assert.match(button, /<FolderPlus className=\{toolbar \? "size-3\.5" : "size-4"\} \/>/);
  assert.doesNotMatch(button, />\s*New folder\s*</, "no word in the button");
  assert.match(button, /aria-label=\{fmt\("zaicode\.folderParts\.newFolder"\)\}/, "the name lives in the label and the tooltip");
  assert.match(button, /border border-border/, "framed, so it is plainly a button");
  assert.match(button, /size-6/);
});

test("no line of its own: New folder stands in the project toolbar and its tooltip carries the count (T-829)", () => {
  const sidebar = source("WorkspaceSidebar.tsx");
  assert.match(sidebar, /zaicodeFolderPlan\.folders\.filter\(\(view\) => !view\.unfiled\)/, "the strip lists named folders, including empty ones, without drawing the unfiled header");
  const inToolbar = /key: "new-folder", keep: 8, node: <ZaicodeNewFolderButton toolbar unfiledCount=\{zaicodeUnfiledCount\} \/>/.exec(sidebar);
  assert.ok(inToolbar, "the button is an item of the project toolbar row");
  assert.ok(sidebar.indexOf('key: "add-project"') > inToolbar.index, "right before the add-project button");
  assert.equal(sidebar.match(/<ZaicodeNewFolderButton/g)?.length, 1, "and nowhere else");
  assert.doesNotMatch(sidebar, /text-foreground-subtlest">\{intl\.formatMessage\(\{ id: "workspaceSidebar\.projectsSection"/, "the Projects line is gone");
  assert.match(source("zaicode/ZaicodeProjectFolderParts.tsx"), /data-zaicode-unfiled-count=\{unfiledCount\}/);
  // A real folder still gets its header (name, count, collapse).
  assert.match(source("zaicode/ZaicodeProjectFolderParts.tsx"), /data-zaicode-folder-header=/);
});
