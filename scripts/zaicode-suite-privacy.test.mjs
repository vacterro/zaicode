import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isBrowserSkillAsset } from "./browser-skill-assets.mjs";
import { scrubRouterBuildRoots } from "./audio/scrub-packaged-identity.mjs";

test("third-party Next build paths are scrubbed independent of the current account", () => {
  for (const account of ["user", "u", "Имя", "李", "Build Bot"]) {
    for (const separator of ["/", "\\", "\\\\", "\\\\\\\\"]) {
      const prefix = ["C:", "Users", account, "AppData", "Local", "9router_WatchEdit", "engine", "build"].join(separator);
      const data = Buffer.from('const role = "user"; /* ' + prefix + " " + prefix + " */");
      const size = data.length;
      assert.equal(scrubRouterBuildRoots(data), 2);
      assert.equal(data.length, size);
      assert.equal(data.includes(prefix), false);
      assert.ok(data.toString().startsWith('const role = "user";'));
      assert.equal(scrubRouterBuildRoots(data), 0);
    }
  }
});

test("browser staging keeps only the two runtime skills", () => {
  for (const path of ["skills", "skills/control-browser", "skills/control-browser/SKILL.md",
    "skills/web-gui-tester/SKILL.md", "docs/api.json", ".zcode-plugin/plugin.json"]) {
    assert.ok(isBrowserSkillAsset("plugin", "plugin/" + path));
  }
  for (const path of ["skills/saipen", "skills/saipal/SKILL.md", "skills/web-gui-tester/.env",
    "skills/control-browser/logs/runtime.log", "skills/.temp-execution.js"]) {
    assert.equal(isBrowserSkillAsset("plugin", "plugin/" + path), false);
  }
});
