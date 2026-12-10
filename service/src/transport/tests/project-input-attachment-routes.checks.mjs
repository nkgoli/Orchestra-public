/** Attachment preview route contracts with synthetic admitted metadata and image bytes. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  registerProjectInputAttachmentRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify access and metadata checks happen before bytes are read, then check exact preview response headers. */
export async function verifyContract() {
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

  await assertContractCase("UI-123/UI-163: image previews require exact project authority and admitted image metadata", async () => {
    const resolutions = [];
    const reads = [];
    const server = await buildHttpServer({
      authenticator: {

        /** Accept only the fixture local-session header. */
        async authenticate(request) {
          return request.localSessionHeader === "session"
            ? {
                status: "authenticated",
                subject: {
                  tenantId: "local",
                  subjectId: "local-user",
                  method: "localSession",
                },
              }
            : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:attachment-preview" },
      correlationIds: { nextId: () => "correlation:attachment-preview" },

      /** Bind image-preview routes to a metadata/byte store fake and project visibility. */
      registerRoutes(instance) {
        registerProjectInputAttachmentRoutes(instance, {
          now: () => "2026-09-04T12:00:00.000Z",
          authorizer: {
            /** Expose previews only for the selected fixture project. */
            async authorize({ projectId }) {
              return projectId === "project:one";
            },
          },
          store: {

            /** Reject unexpected writes during this read-only preview test. */
            async admit() {
              throw new Error("not used");
            },

            /** Record resolution scope and vary media type or size to exercise preview admission. */
            async resolveForMessage(input) {
              resolutions.push(input);
              const mediaType = input.attachmentIds[0] === "attachment:text"
                ? "text/plain"
                : "image/png";
              const byteLength = input.attachmentIds[0] === "attachment:large"
                ? (4 * 1024 * 1024) + 1
                : imageBytes.byteLength;
              return [{
                attachmentId: input.attachmentIds[0],
                versionId: `${input.attachmentIds[0]}:v1`,
                safeName: "preview.png",
                detectedMediaType: mediaType,
                byteLength,
                contentDigest: `sha256:${"a".repeat(64)}`,
              }];
            },

            /** Capture authorized byte reads and return the four-byte image fixture. */
            async readBytes(input) {
              reads.push(input);
              return imageBytes;
            },

            /** Provide the unused deletion port without modifying storage. */
            async deleteProject() {},
          },
        });
      },
    });
    try {
      const unauthenticated = await server.inject({
        method: "GET",
        url: "/projects/project:one/chat-attachments/attachment:image/preview",
      });
      assert.equal(unauthenticated.statusCode, 401);

      const hidden = await server.inject({
        method: "GET",
        url: "/projects/project:other/chat-attachments/attachment:image/preview",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(hidden.statusCode, 404);
      assert.equal(resolutions.length, 0);

      const unsupported = await server.inject({
        method: "GET",
        url: "/projects/project:one/chat-attachments/attachment:text/preview",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(unsupported.statusCode, 404);

      const oversized = await server.inject({
        method: "GET",
        url: "/projects/project:one/chat-attachments/attachment:large/preview",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(oversized.statusCode, 404);
      assert.equal(reads.length, 0);

      const response = await server.inject({
        method: "GET",
        url: "/projects/project:one/chat-attachments/attachment:image/preview",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-type"], "image/png");
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.deepEqual(response.rawPayload, imageBytes);
      assert.deepEqual(resolutions.at(-1), {
        projectId: "project:one",
        sourceActorId: "local-user",
        attachmentIds: ["attachment:image"],
      });
      assert.deepEqual(reads, [{
        projectId: "project:one",
        attachmentId: "attachment:image",
      }]);
    } finally {
      await server.close();
    }
  });
}
