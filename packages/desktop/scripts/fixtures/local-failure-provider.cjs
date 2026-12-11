#!/usr/bin/env node
/**
 * Deterministic local provider fixture (SRC-372/T-520 P0-E).
 *
 * Failure evidence for the focus/retry acceptance must come from the real
 * provider/transport boundary, not from fabricated renderer error state, and it
 * must not spend a paid vendor credential. This server answers a scripted
 * sequence on loopback so the application's own recovery path sees genuine HTTP
 * failures: a transient 500, a 429 with Retry-After, a hung response, a
 * permanent invalid_request, then success.
 *
 * Usage:
 *   node local-failure-provider.cjs                # serve on an ephemeral port
 *   node local-failure-provider.cjs --port 8787
 *   node local-failure-provider.cjs --selftest     # assert the script, exit 0/1
 */

const http = require("node:http");

/** Ordered script; `--selftest` and the server walk the same list. */
const SCRIPT = [
  {
    name: "transient-500",
    failureKind: "transient",
    status: 500,
    respond: (res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "server_error", message: "fixture overload" } }));
    },
  },
  {
    name: "rate-limit-429",
    failureKind: "rate_limit",
    status: 429,
    retryAfterMs: 2_000,
    respond: (res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
      res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "fixture rate limit" } }));
    },
  },
  {
    name: "timeout-hang",
    failureKind: "transient",
    status: null,
    respond: (res) => {
      // Never answers: the client-side deadline produces the failure.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": fixture hang\n\n");
    },
  },
  {
    name: "permanent-400",
    failureKind: "permanent",
    status: 400,
    respond: (res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { type: "invalid_request_error", message: "fixture unsupported request" },
        }),
      );
    },
  },
  {
    name: "success",
    failureKind: null,
    status: 200,
    respond: (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "fixture-ok", type: "message", content: [] }));
    },
  },
];

function createServer() {
  let cursor = 0;
  const server = http.createServer((req, res) => {
    // Any path is served; the fixture is chosen by position, with an optional
    // explicit override so a test can ask for one scripted case by name.
    const requested = req.headers["x-zaicode-fixture"];
    const step =
      (typeof requested === "string" && SCRIPT.find((entry) => entry.name === requested)) ||
      SCRIPT[Math.min(cursor, SCRIPT.length - 1)];
    if (!requested) cursor += 1;
    res.setHeader("x-zaicode-fixture-step", step.name);
    step.respond(res);
  });
  return { server, reset: () => (cursor = 0), script: SCRIPT };
}

async function selftest() {
  const { server, script } = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const failures = [];
  try {
    for (const step of script) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 750);
      try {
        const response = await fetch(base, {
          method: "POST",
          headers: { "x-zaicode-fixture": step.name, "content-type": "application/json" },
          body: "{}",
          signal: controller.signal,
        });
        const header = response.headers.get("x-zaicode-fixture-step");
        if (header !== step.name) failures.push(`${step.name}: served ${header}`);
        if (step.status !== null && response.status !== step.status) {
          failures.push(`${step.name}: status ${response.status} (expected ${step.status})`);
        }
        if (step.name === "rate-limit-429" && response.headers.get("retry-after") !== "2") {
          failures.push("rate-limit-429: missing Retry-After");
        }
        if (step.status === null) {
          // The hang must NOT complete: the abort below is the expected outcome.
          try {
            await response.arrayBuffer();
            failures.push("timeout-hang completed instead of hanging");
          } catch {
            // expected: the client-side deadline aborts a hung body
          }
        } else {
          await response.arrayBuffer().catch(() => undefined);
        }
      } catch (error) {
        if (step.name !== "timeout-hang") {
          failures.push(`${step.name}: ${error.message}`);
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  } finally {
    server.close();
  }
  if (failures.length > 0) {
    console.error(`[fixture] FAIL\n${failures.join("\n")}`);
    return 1;
  }
  console.log(`[fixture] PASS ${script.length} scripted provider outcomes`);
  return 0;
}

if (require.main === module) {
  if (process.argv.includes("--selftest")) {
    selftest().then((code) => process.exit(code));
  } else {
    const portFlag = process.argv.indexOf("--port");
    const port = portFlag > -1 ? Number(process.argv[portFlag + 1]) : 0;
    const { server, script } = createServer();
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      console.log(
        `[fixture] listening on http://127.0.0.1:${address.port} — ${script
          .map((step) => step.name)
          .join(" → ")}`,
      );
    });
  }
}

module.exports = { createServer, SCRIPT };
