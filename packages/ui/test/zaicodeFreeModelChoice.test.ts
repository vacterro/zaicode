import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { ZaicodeFreeModelChoiceView } from "../src/zaicode/ZaicodeFreeModelChoice.js";

const EN: Record<string, string> = {
  "common.loading": "Loading...",
  "common.retry": "Retry",
  "zaicode.firstModel.label": "Free model without an API key",
  "zaicode.firstModel.choose": "Choose a model",
  "zaicode.firstModel.notice":
    "When you send, the selected service receives your request and context. Usage limits apply.",
  "zaicode.firstModel.empty": "No free models available right now.",
  "zaicode.firstModel.failed": "Could not connect the model. Check the route settings.",
};

const text = (id: string) => EN[id] ?? id;
const base = { pending: false, saving: false, failed: false, text, onChoose: () => undefined, onRetry: () => undefined };

test("first free model choice offers only the anonymous scan choices", () => {
  const html = renderToStaticMarkup(
    createElement(ZaicodeFreeModelChoiceView, {
      ...base,
      choices: [
        { id: "kilo/kilo-auto/free", provider: "Kilo Gateway (free)" },
        { id: "pol/openai-fast", provider: "Pollinations (free)" },
      ],
    }),
  );
  assert.match(html, /data-testid="zaicode-free-model-choice"/);
  assert.match(html, /Kilo Gateway \(free\) · kilo\/kilo-auto\/free/);
  assert.match(html, /Pollinations \(free\) · pol\/openai-fast/);
  assert.match(html, /Free model without an API key/);
  assert.match(
    html,
    /When you send, the selected service receives your request and context\. Usage limits apply\./,
  );
  assert.doesNotMatch(html, /No free models available/);
  assert.doesNotMatch(html, />Retry</);
});

test("first free model choice says when nothing free is available and offers Retry", () => {
  const html = renderToStaticMarkup(
    createElement(ZaicodeFreeModelChoiceView, { ...base, choices: [] }),
  );
  assert.doesNotMatch(html, /zaicode-free-model-choice/);
  assert.match(html, /No free models available right now\./);
  assert.match(html, />Retry</);
});

test("first free model choice shows loading while the scan is pending and the failure notice after", () => {
  const pending = renderToStaticMarkup(
    createElement(ZaicodeFreeModelChoiceView, { ...base, choices: [], pending: true }),
  );
  assert.match(pending, /Loading\.\.\./);
  assert.doesNotMatch(pending, />Retry</);

  const failed = renderToStaticMarkup(
    createElement(ZaicodeFreeModelChoiceView, { ...base, choices: [], failed: true }),
  );
  assert.match(failed, /Could not connect the model\. Check the route settings\./);
  assert.match(failed, />Retry</);
});
