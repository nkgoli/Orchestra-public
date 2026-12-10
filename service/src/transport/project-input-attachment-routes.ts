/** Admit bounded chat attachment bytes under project authority and serve only small supported image previews. The store owns safe names, content detection and replay identity. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  ProjectInputAttachmentReference,
  ProjectInputAttachmentStorePort,
  StoredProjectInputAttachment,
} from "../ports/index.js";
import {
  MAX_PROJECT_INPUT_ATTACHMENT_PREVIEW_BYTES,
} from "../ports/index.js";
import { ADJUSTABLE_LIMITS } from "../domain/index.js";

/** ADR-327: the body may be as large as the largest attachment a person can set; the store applies their setting. */
const MAX_ATTACHMENT_BODY_BYTES = ADJUSTABLE_LIMITS.attachmentMegabytes.maximum * 1024 * 1024;

const PREVIEWABLE_IMAGE_MEDIA_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export interface ProjectInputAttachmentRouteDependencies {
  readonly store: ProjectInputAttachmentStorePort;
  readonly now: () => string;
  /** ADR-327: the largest image preview (4 MiB by default). */
  readonly previewBytes?: () => number;
  readonly authorizer: {
    authorize(input: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId: string;
    }): Promise<boolean>;
  };
}

/** Register binary admission and image previews; return stable attachment references instead of storage paths. */
export function registerProjectInputAttachmentRoutes(
  server: FastifyInstance,
  dependencies: ProjectInputAttachmentRouteDependencies,
): void {
  if (!server.hasContentTypeParser("application/octet-stream")) {
    server.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer", bodyLimit: MAX_ATTACHMENT_BODY_BYTES },
      (_request, body, done) => done(null, body),
    );
  }
  server.post("/projects/:projectId/chat-attachments", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    if (!(await authorized(request, projectId, dependencies))) throw notFound();
    const bytes = request.body;
    if (!(bytes instanceof Uint8Array)) throw invalid("ATTACHMENT_BODY_INVALID");
    const displayName = decodedHeader(request, "x-orchestra-file-name", 1_024);
    const idempotencyKey = header(request, "x-orchestra-idempotency-key", 128);
    const declaredMediaType = optionalHeader(
      request,
      "x-orchestra-declared-media-type",
      256,
    );
    let attachment: StoredProjectInputAttachment;
    try {
      attachment = await dependencies.store.admit({
        projectId,
        sourceActorId: request.orchestraAuth.subjectId,
        idempotencyKey: identifier(idempotencyKey),
        displayName,
        ...(declaredMediaType === undefined ? {} : { declaredMediaType }),
        bytes,
        createdAt: dependencies.now(),
      });
    } catch (error: unknown) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "ATTACHMENT_ADMISSION_FAILED";
      throw invalid(code);
    }
    await reply.code(201).send({
      attachment: {
        attachmentId: attachment.attachmentId,
        versionId: attachment.versionId,
        safeName: attachment.safeName,
        detectedMediaType: attachment.detectedMediaType,
        byteLength: attachment.byteLength,
        contentDigest: attachment.contentDigest,
      },
    });
  });
  server.get(
    "/projects/:projectId/chat-attachments/:attachmentId/preview",

    async (request, reply) => {
      const params = object(request.params);
      const projectId = identifier(params["projectId"]);
      const attachmentId = identifier(params["attachmentId"]);
      if (!(await authorized(request, projectId, dependencies))) throw notFound();
      let attachment: ProjectInputAttachmentReference | undefined;
      try {
        [attachment] = await dependencies.store.resolveForMessage({
          projectId,
          sourceActorId: request.orchestraAuth.subjectId,
          attachmentIds: [attachmentId],
        });
      } catch {
        throw notFound();
      }
      if (attachment === undefined) throw notFound();
      if (!PREVIEWABLE_IMAGE_MEDIA_TYPES.has(attachment.detectedMediaType)) {
        throw notFound();
      }
      const previewBytes = dependencies.previewBytes?.() ?? MAX_PROJECT_INPUT_ATTACHMENT_PREVIEW_BYTES;
      if (attachment.byteLength > previewBytes) {
        throw notFound();
      }
      const bytes = await dependencies.store.readBytes({
        projectId,
        attachmentId,
      });
      if (bytes === undefined) throw notFound();
      if (
        bytes.byteLength !== attachment.byteLength ||
        bytes.byteLength > previewBytes
      ) {
        throw Object.assign(new Error("ATTACHMENT_PREVIEW_INTEGRITY_FAILED"), {
          statusCode: 409,
        });
      }
      await reply
        .header("Cache-Control", "no-store")
        .header("Content-Type", attachment.detectedMediaType)
        .header("Content-Length", String(bytes.byteLength))
        .header("X-Content-Type-Options", "nosniff")
        .send(Buffer.from(bytes));
    },
  );
}

/** Resolve the caller’s tenant/project grant before attachment admission or lookup. */
async function authorized(
  request: FastifyRequest,
  projectId: string,
  dependencies: ProjectInputAttachmentRouteDependencies,
): Promise<boolean> {
  return await dependencies.authorizer.authorize({
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    projectId,
  });
}

/** Require object route parameters before reading project and attachment identifiers. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Require one nonempty, bounded header string without NUL bytes. */
function header(request: FastifyRequest, name: string, max: number): string {
  const value = request.headers[name];
  if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) {
    throw invalid();
  }
  return value;
}

/** Preserve an absent media-type declaration; validate present values with the same header rules. */
function optionalHeader(
  request: FastifyRequest,
  name: string,
  max: number,
): string | undefined {
  const value = request.headers[name];
  if (value === undefined) return undefined;
  return header(request, name, max);
}

/** Decode the transported display name and limit its decoded length; storage separately chooses a safe name. */
function decodedHeader(request: FastifyRequest, name: string, max: number): string {
  try {
    const value = decodeURIComponent(header(request, name, max));
    if (value.length === 0 || value.length > 255) throw invalid();
    return value;
  } catch {
    throw invalid("ATTACHMENT_NAME_INVALID");
  }
}

/** Validate bounded project, attachment and replay identifiers before storage access. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    throw invalid();
  }
  return value;
}

/** Map attachment request/admission failures to HTTP 400; the server controls the public error envelope. */
function invalid(code = "ATTACHMENT_REQUEST_INVALID"): Error {
  return Object.assign(new Error(code), { statusCode: 400 });
}

/** Hide unauthorized, unavailable and unsupported-preview attachments behind one response. */
function notFound(): Error {
  return Object.assign(new Error("resource not found"), { statusCode: 404 });
}
