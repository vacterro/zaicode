import { relative } from "node:path";

// Developer machines can carry unrelated installed skills under the browser
// plugin. The two official browser documents are the complete runtime contract.
export function isBrowserSkillAsset(pluginRoot, sourcePath) {
  const [folder, skill, file, ...extra] = relative(pluginRoot, sourcePath).split(/[\\/]/);
  if (folder !== "skills" || !skill) return true;
  return ["control-browser", "web-gui-tester"].includes(skill) &&
    (!file || (file === "SKILL.md" && extra.length === 0));
}
