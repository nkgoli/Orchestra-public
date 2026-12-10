/** Verifies the private ACP host reads only integrity-bound images inside the assigned workspace. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPromptAttachments } from "../../../../../integrations/acp/runtime-host/prompt-attachments.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

export async function verifyContract() {
  await assertContractCase("P10ACPMEDIA-01/NFR-SEC-001: ACP media loading verifies workspace containment, length and digest", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-acp-image-"));
    try {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await mkdir(join(root, "inputs", "message"), { recursive: true });
      await writeFile(join(root, "inputs", "message", "screen.png"), bytes);
      const descriptor = { relativePath: "inputs/message/screen.png", mediaType: "image/png",
        byteLength: bytes.length, contentDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
      assert.deepEqual(await loadPromptAttachments(root, [descriptor]),
        [{ mediaType: "image/png", data: bytes.toString("base64") }]);
      await assert.rejects(loadPromptAttachments(root, [{ ...descriptor, byteLength: bytes.length + 1 }]),
        /ACP_RUNTIME_PROMPT_ATTACHMENT_INTEGRITY_FAILED/u);
      await assert.rejects(loadPromptAttachments(root, [{ ...descriptor, relativePath: "../screen.png" }]),
        /ACP_RUNTIME_PROMPT_ATTACHMENT_INVALID/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
