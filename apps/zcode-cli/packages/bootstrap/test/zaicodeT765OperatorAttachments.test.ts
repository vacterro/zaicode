import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  operatorTaskAttachmentsPath,
  operatorTaskCarrierPath,
  operatorTaskDeliveryPath,
  publishOperatorTaskCarrier,
  removeOperatorTaskCarrier,
} from "../src/zcode-protocol-v4/commands/operator-task-carrier.js";

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    SAIPEN_HOME: join(root, "no-saipen-home"),
    SAIPEN_INGRESS_HOOK: join(root, "no-hook.py"),
  };
}

test("XXVII §7: the carrier binds the accepted message's exact attachments", async () => {
  const root = mkdtempSync(join(tmpdir(), "t765-attachments-"));
  try {
    const project = join(root, "project");
    mkdirSync(join(project, ".saipen"), { recursive: true });
    const messageId = "queue_t765_attachments";
    const text = "Apply the attached handoff.\n";
    const attachment = {
      ref: "artifact://handoff/SAIHANDOFF-XXV.md",
      fileName: "SAIHANDOFF XXV-145ab20c.txt",
      mime: "text/plain",
      bytes: 18169,
      sha256: `sha256:${"a".repeat(64)}`,
    };
    const publication = await publishOperatorTaskCarrier({
      projectPath: project,
      text,
      messageId,
      sessionId: "sess_t765",
      provenance: { origin: "real_user", humanAuthored: true },
      attachments: [attachment],
      env: isolatedEnv(root),
      timeoutMs: 5_000,
    });
    assert.ok(publication, "the carrier is published even when the seal is unavailable");
    assert.equal(
      readFileSync(operatorTaskCarrierPath(project, messageId), "utf8"),
      "Apply the attached handoff.",
      "the carrier holds the exact normalized operator bytes",
    );

    const manifestPath = operatorTaskAttachmentsPath(project, messageId);
    assert.equal(existsSync(manifestPath), true, "the exact attachment manifest exists");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.deepEqual(manifest.attachments, [attachment]);
    assert.equal(manifest.message_id, messageId);
    assert.equal(manifest.digest, publication.digest);

    const delivery = JSON.parse(readFileSync(operatorTaskDeliveryPath(project, messageId), "utf8"));
    assert.deepEqual(delivery.attachments, [attachment]);

    await removeOperatorTaskCarrier(project, messageId);
    assert.equal(existsSync(operatorTaskCarrierPath(project, messageId)), false);
    assert.equal(existsSync(manifestPath), false, "cancellation removes the attachment manifest too");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("XXVII §7: a message without attachments writes no attachment manifest", async () => {
  const root = mkdtempSync(join(tmpdir(), "t765-noatt-"));
  try {
    const project = join(root, "project");
    mkdirSync(join(project, ".saipen"), { recursive: true });
    const messageId = "queue_t765_plain";
    const publication = await publishOperatorTaskCarrier({
      projectPath: project,
      text: "plain request\n",
      messageId,
      sessionId: "sess_t765",
      provenance: { origin: "real_user", humanAuthored: true },
      env: isolatedEnv(root),
      timeoutMs: 5_000,
    });
    assert.ok(publication);
    assert.equal(existsSync(operatorTaskAttachmentsPath(project, messageId)), false);
    const delivery = JSON.parse(readFileSync(operatorTaskDeliveryPath(project, messageId), "utf8"));
    assert.equal(delivery.attachments, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
