import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

/**
 * T-802: an effect must not depend on something its component makes anew on every render.
 *
 * The AI Director hung the window: `refresh` listed a plain `fmt` arrow among its dependencies, an
 * effect ran `refresh`, its answer rendered the console, the new `fmt` gave a new `refresh` and the
 * effect ran again, thousands of times. Types and unit tests saw nothing wrong.
 */
const SRC = join(import.meta.dirname, "../src");
const EFFECT = /^(React\.)?use(Layout|Insertion)?Effect$/;
const MEMO = /^(React\.)?use(Callback|Memo)$/;

/** Runs on every render by design: it acts only on a one-shot request that it takes away. */
const ALLOWED = new Set(["prompt-editor/ZaicodeSaipenControls.tsx: sendWork"]);

function unstableEffectDependencies(name: string, text: string): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const dependenciesOf = (call: ts.CallExpression): string[] => {
    const list = call.arguments.at(-1);
    return call.arguments.length > 1 && list && ts.isArrayLiteralExpression(list)
      ? list.elements.filter(ts.isIdentifier).map((element) => element.text)
      : [];
  };
  const inspect = (body: ts.Node) => {
    const unstable = new Set<string>();
    const memos = new Map<string, string[]>();
    const effects: string[][] = [];
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name) unstable.add(node.name.text);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        let value = node.initializer;
        while (ts.isAsExpression(value) || ts.isParenthesizedExpression(value))
          value = value.expression;
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
          unstable.add(node.name.text);
        if (ts.isArrayLiteralExpression(value) || ts.isObjectLiteralExpression(value))
          unstable.add(node.name.text);
        if (ts.isCallExpression(value) && MEMO.test(value.expression.getText(file))) {
          memos.set(node.name.text, dependenciesOf(value));
        }
      }
      if (ts.isCallExpression(node) && EFFECT.test(node.expression.getText(file)))
        effects.push(dependenciesOf(node));
      if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    ts.forEachChild(body, visit);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [memo, dependencies] of memos) {
        if (unstable.has(memo) || !dependencies.some((dependency) => unstable.has(dependency)))
          continue;
        unstable.add(memo);
        grew = true;
      }
    }
    for (const dependencies of effects) {
      for (const dependency of dependencies)
        if (unstable.has(dependency)) found.push(`${name}: ${dependency}`);
    }
  };
  const all = (node: ts.Node) => {
    if (ts.isFunctionLike(node) && "body" in node && node.body) inspect(node.body as ts.Node);
    ts.forEachChild(node, all);
  };
  all(file);
  return found;
}

test("the check sees the Director's loop, through the callback in between", () => {
  const loop = `function View() {
    const fmt = (id: string) => intl.formatMessage({ id });
    const refresh = useCallback(async () => { setError(fmt("a")); }, [fmt]);
    useEffect(() => { void refresh(); }, [refresh]);
  }`;
  assert.deepEqual(unstableEffectDependencies("View.tsx", loop), ["View.tsx: refresh"]);
  const still = loop.replace(
    "(id: string) => intl.formatMessage({ id })",
    "useCallback((id: string) => id, [intl])",
  );
  assert.deepEqual(unstableEffectDependencies("View.tsx", still), []);
});

test("no effect depends on a function or a literal its component makes on every render", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => /\.tsx?$/.test(path) && !path.includes("i18n/locales/"));
  const found = files.flatMap((path) => {
    const text = readFileSync(join(SRC, path), "utf8");
    return /Effect\(/.test(text) ? unstableEffectDependencies(path, text) : [];
  });
  assert.deepEqual(
    found.filter((entry) => !ALLOWED.has(entry)),
    [],
  );
});
