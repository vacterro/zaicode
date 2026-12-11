// T-554: the plain Web client is permanently server-local. The former TODO
// suggested remote workspace might be implemented here; the recorded decision
// (E-8692) keeps the graceful refusal and points users to Desktop instead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { refuseWebRemoteConnect } from "../src/webRemoteWorkspaceSupport.js";
import type { RemoteTarget } from "@zcode/shared";

const TARGETS: readonly RemoteTarget[] = [
  { kind: "ssh", host: "example.test", username: "operator" },
  { kind: "wsl", distro: "Ubuntu" },
  { kind: "docker", container: "dev-box" },
];

test("T-554: Web mode refuses every remote target without claiming success", () => {
  for (const target of TARGETS) {
    const result = refuseWebRemoteConnect(target);
    assert.equal(result.success, false, `${target.kind} must fail closed`);
    assert.match(result.error, /Desktop client/, `actionable message for ${target.kind}`);
    assert.match(result.error, new RegExp(target.kind), `target kind quoted for ${target.kind}`);
  }
});

test("T-554: the refusal never leaks connection secrets into the error string", () => {
  const result = refuseWebRemoteConnect({
    kind: "ssh",
    host: "example.test",
    username: "operator",
    password: "top-secret",
    privateKeyPassphrase: "also-secret",
  });
  assert.equal(result.success, false);
  assert.equal(result.error.includes("top-secret"), false);
  assert.equal(result.error.includes("also-secret"), false);
});
