/** ADR-351/UI-157/UI-174: authenticated exact-project generated images, addressed only by opaque image ID and bounded offset. */
import type { FastifyInstance } from "fastify";
import { parseChatImageChunk } from "@orchestra/schemas/wire/chat-images";
import type { GeneratedChatImageStorePort } from "../ports/index.js";
import { MAX_CHAT_IMAGE_BYTES } from "../ports/index.js";

export interface ChatImageRouteDependencies {
  readonly store: GeneratedChatImageStorePort;
  readonly authorize: (input: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string }) => Promise<boolean>;
}

/** A missing image and an inaccessible project share a denial; credentials, host paths and external URLs are never returned. */
export function registerChatImageRoutes(server: FastifyInstance, dependencies: ChatImageRouteDependencies): void {
  server.get<{ Params: { projectId: string; imageId: string } }>("/projects/:projectId/chat-images/:imageId", async (request, reply) => {
    const { projectId, imageId } = request.params;
    const authority = { tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId, projectId };
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(projectId) || !await dependencies.authorize(authority)) throw refused(404);
    const query = request.query;
    if (typeof query !== "object" || query === null || Array.isArray(query) || Object.keys(query).join(",") !== "offset" ||
        !/^image:[a-f0-9]{64}$/u.test(imageId)) throw refused(400);
    const value = (query as Record<string, unknown>)["offset"];
    if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,8})$/u.test(value) || Number(value) > MAX_CHAT_IMAGE_BYTES) throw refused(400);
    let chunk;
    try { chunk = await dependencies.store.chunk(projectId, imageId, Number(value)); }
    catch (error) {
      if (error instanceof Error && error.message === "CHAT_IMAGE_REQUEST_INVALID") throw refused(400);
      throw refused(404);
    }
    if (chunk === undefined || !await dependencies.authorize(authority)) throw refused(404);
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(parseChatImageChunk(chunk));
  });
}

/** Preserve stable content-free route denials in the shared HTTP error envelope. */
function refused(statusCode: number): Error {
  const code = statusCode === 404 ? "CHAT_IMAGE_NOT_FOUND" : "CHAT_IMAGE_REQUEST_INVALID";
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
