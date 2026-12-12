import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { setZaicodeActiveMessages, zaicodeActiveText } from "../src/i18n/activeText.js";
import { MESSAGES } from "../src/i18n/messages.js";

/**
 * T-798: the window shows no English that bypasses the locale files.
 * The check reads the syntax tree: JSX text, text-bearing attributes and toast
 * messages. A string that is deliberately not translated is listed below with
 * the reason, so a new one is a decision and not an accident.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const TEXT_ATTRIBUTES = new Set([
  "title", "aria-label", "label", "placeholder", "hint", "alt", "description", "heading",
  "tooltip", "subtitle", "note", "emptyText", "summary", "confirmLabel", "cancelLabel",
]);

const NOT_TRANSLATED: readonly { file: string; text: RegExp; why: string }[] = [
  { file: "prompt-editor/ZaicodeComposerMoreMenu.tsx", text: /^Auto-Goal$/, why: "feature name" },
  { file: "settings/ZaicodeRouterSettings.tsx", text: /^9router$/, why: "product name" },
  { file: "settings/ZaicodeDiamondSettings.tsx", text: /^claude$/, why: "model id sample" },
  { file: "settings/ZaicodeDispatchSettings.tsx", text: /^(Gemini|gemini --yolo)$/, why: "sample command" },
  { file: "settings/ZaicodeRouterProviders.tsx", text: /^https:\/\/api\.example\.com\/v1$/, why: "sample URL" },
  { file: "settings/ZaicodeSaimailSettings.tsx", text: /^(C:\\mail\\operator|saimail-local init .*)$/, why: "sample path and command" },
  { file: "settings/ZaicodeTypographySettings.tsx", text: /^const answer = /, why: "code sample for judging a font" },
  { file: "settings/ZaicodeWorkersSettings.tsx", text: /^(PS C:\\project> claude|● Bash\(saipen status\))/, why: "terminal sample for judging a font" },
  { file: "zaicode/ZaicodeMemoryExplainer.tsx", text: /^~\/\.zcode\//, why: "path" },
  { file: "zaicode/director/ZaicodeDirectorConsolePanels.tsx", text: /^\w+=$/, why: "log-style id row" },
  { file: "zaicode/director/ZaicodeDirectorInteractPanel.tsx", text: /^(· cmd=\$\{\}|OPERATOR_INGRESS · sendText)$/, why: "protocol ids" },
  { file: "zaicode/ZaicodeUsageEfficiency.tsx", text: /^(optimAIzr Engine|v0\.10\.2 · MIT)$/, why: "third-party product name and version" },
  { file: "zaicode/saiasui/", text: /\{ .*\}/, why: "stylesheet" },
  { file: "components/ai-elements/", text: /./, why: "vendored kit: only the parts without text are mounted (tool.tsx is translated)" },
  { file: "ConfirmDialog.tsx", text: /^esc$/, why: "key name" },
  { file: "ErrorBoundary.tsx", text: /^(Copied Report|Copy Diagnostic Report|Version:|Error Stack:|Component Stack:)$/, why: "crash screen: the locale provider may be what crashed" },
  { file: "ModelTrajectoryPane", text: /^(tok|\[image|querySource: \$\{\})$/, why: "developer trace" },
  { file: "settings/HookForm.tsx", text: /^\{ /, why: "sample JSON" },
  { file: "settings/McpServerForm.tsx", text: /^(\{|my-mcp-server$|npx$|-y @|https:)/, why: "sample configuration" },
  { file: "settings/model-provider-section/ProviderFamilyModeHeader.tsx", text: /^Start Plan$/, why: "product name" },
  { file: "settings/RemotePluginSyncDialog.tsx", text: /^inline$/, why: "source id" },
  { file: "settings/saved-workflows/", text: /^(true|false|\$\{\}\.dwf\.ts · TypeScript)$/, why: "values and a file name" },
  { file: "settings/usage-stats/", text: /^tokens\/s$/, why: "unit" },
  { file: "SettingsPage.tsx", text: /^Discord SAIPEN COMMUNITY$/, why: "server name" },
  { file: "ToolCallBlocks/renderers/", text: /^[A-Za-z]+(_[a-z]+)?$/, why: "tool names" },
  { file: "v4/ConversationQueuePanel.tsx", text: /^(\/compact|goal cc all)$/, why: "commands" },
  { file: "v4/ConversationRowView.tsx", text: /^(goal cc all|turn ·)$/, why: "command, developer turn header" },
  { file: "v4/SessionSubscriptionErrorPanel.tsx", text: /^(unknown|· ordinal \$\{\})$/, why: "diagnostic reference line" },
];

function surfaceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "i18n" ? [] : surfaceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const decode = (text: string): string =>
  text.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const isProse = (text: string): boolean => /[A-Za-z]{3,}/.test(text) && /[a-z]/.test(text);

function literals(file: string): { line: number; text: string }[] {
  const sourceFile = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: { line: number; text: string }[] = [];
  const add = (node: ts.Node, raw: string): void => {
    const text = decode(raw).replace(/\s+/g, " ").trim();
    if (isProse(text)) found.push({ line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1, text });
  };
  const literal = (node: ts.Node | undefined): void => {
    if (!node) return;
    if (ts.isStringLiteralLike(node)) add(node, node.text);
    else if (ts.isTemplateExpression(node)) {
      add(node, node.head.text + node.templateSpans.map((span) => `\${}${span.literal.text}`).join(""));
      for (const span of node.templateSpans) literal(span.expression);
    } else if (ts.isConditionalExpression(node)) {
      literal(node.whenTrue);
      literal(node.whenFalse);
    } else if (ts.isBinaryExpression(node)) {
      // `a === "b"` compares ids; only operators that yield their operands show text.
      const shows = [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.PlusToken];
      if (shows.includes(node.operatorToken.kind)) {
        literal(node.left);
        literal(node.right);
      }
    } else if (ts.isParenthesizedExpression(node)) literal(node.expression);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) add(node, node.text);
    else if (ts.isJsxAttribute(node) && TEXT_ATTRIBUTES.has(node.name.getText())) {
      const value = node.initializer;
      if (value && ts.isStringLiteral(value)) add(value, value.text);
      else if (value && ts.isJsxExpression(value)) literal(value.expression);
    } else if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) literal(node.expression);
    else if (ts.isCallExpression(node) && /^toast(\.\w+)?$/.test(node.expression.getText())) literal(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

test("T-798: the window holds no English text outside the locale files", () => {
  const files = surfaceFiles(SRC);
  assert.ok(files.length > 900, "the walk reached the surface");
  const used = new Set<number>();
  const left: string[] = [];
  for (const file of files) {
    const path = relative(SRC, file).replaceAll("\\", "/");
    for (const { line, text } of literals(file)) {
      const allowed = NOT_TRANSLATED.findIndex((entry) => path.startsWith(entry.file) && entry.text.test(text));
      if (allowed >= 0) used.add(allowed);
      else left.push(`${path}:${line} ${text.slice(0, 90)}`);
    }
  }
  assert.deepEqual(left, [], "move the text into src/i18n/locales (all 33 files) and read it with useZCodeIntl");
  assert.deepEqual(NOT_TRANSLATED.filter((_, index) => !used.has(index)).map((entry) => `${entry.file} ${entry.text}`), [], "no stale exceptions");
});

test("T-798: code outside React reads the language the window shows", () => {
  const id = "zaicode.engineBar.openAProjectFirstThe";
  assert.equal(zaicodeActiveText(id), MESSAGES["en-US"][id], "en-US answers before the provider mounts");
  try {
    setZaicodeActiveMessages(MESSAGES["ru-RU"]);
    assert.equal(zaicodeActiveText(id), MESSAGES["ru-RU"][id]);
    assert.notEqual(zaicodeActiveText(id), MESSAGES["en-US"][id]);
    assert.equal(zaicodeActiveText("zaicode.workers.startedIn", { engine: "CX", projectName: "demo" }).includes("CX"), true);
    assert.equal(zaicodeActiveText("no.such.key"), "no.such.key");
  } finally {
    setZaicodeActiveMessages(MESSAGES["en-US"]);
  }
});

test("T-798: every message id written with a default text exists in the catalogs", () => {
  // formatMessage falls back to defaultMessage in silence, so a forgotten id is English in every language.
  const known = MESSAGES["en-US"];
  const missing = surfaceFiles(SRC).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/\bid:\s*"([\w.-]+)",\s*defaultMessage:/g)]
      .filter((match) => !(match[1]! in known))
      .map((match) => `${relative(SRC, file)}: ${match[1]}`),
  );
  assert.deepEqual(missing, []);
});
