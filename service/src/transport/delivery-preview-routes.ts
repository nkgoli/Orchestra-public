/** Project-scoped control of managed delivery previews. Routes accept declarative Node launch metadata and delegate process lifecycle to the supervisor. */
import type { FastifyInstance, FastifyRequest } from "fastify";

import type {
  DeliveryPreviewProjection,
  DeliveryPreviewSupervisorPort,
  NodeWebDeliveryPreviewDeclaration,
} from "../ports/index.js";

export interface DeliveryPreviewRouteAuthorizer {
  authorize(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly projectId: string;
  }): Promise<boolean>;
}

export interface DeliveryPreviewRouteDependencies {
  readonly supervisor: Pick<
    DeliveryPreviewSupervisorPort,
    "observe" | "publishNodeWeb" | "start" | "restart" | "stop"
  >;
  readonly authorizer: DeliveryPreviewRouteAuthorizer;
  readonly refreshVerified?: (projectId: string) => Promise<DeliveryPreviewProjection | undefined>;
  readonly review?: (projectId: string, approvalId: string) => Promise<DeliveryPreviewProjection | undefined>;
  /** ADR-498: the project's running Preview page drawn once and mapped for pointing; absent when it cannot be drawn. */
  readonly snapshot?: (projectId: string, request: { readonly width: number; readonly height: number; readonly path?: string }) => Promise<{
    readonly path: string; readonly width: number; readonly height: number; readonly png: Uint8Array; readonly elements: readonly object[];
  }>;
}

/** Authenticated control plane for ADR-074's managed delivery preview. */
export function registerDeliveryPreviewRoutes(
  server: FastifyInstance,
  dependencies: DeliveryPreviewRouteDependencies,
): void {
  server.get("/phase5/delivery-preview", async (request, reply) => {
    const query = object(request.query);
    exactKeys(query, ["projectId"]);
    const projectId = identifier(query["projectId"]);
    await authorize(request, dependencies, projectId);
    await reply.send(dependencies.supervisor.observe(projectId));
  });

  // ADR-498: the running page at the path the Preview pane shows, drawn at its size, with the elements a person can point at.
  server.get("/phase5/delivery-preview/snapshot", async (request, reply) => {
    const query = object(request.query);
    exactKeys(query, query["path"] === undefined ? ["projectId", "width", "height"] : ["projectId", "width", "height", "path"]);
    const projectId = identifier(query["projectId"]);
    const width = dimension(query["width"]);
    const height = dimension(query["height"]);
    const path = query["path"] === undefined ? undefined : pagePath(query["path"]);
    await authorize(request, dependencies, projectId);
    const snapshot = dependencies.snapshot;
    if (snapshot === undefined) {
      throw Object.assign(new Error("PREVIEW_SNAPSHOT_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "PREVIEW_SNAPSHOT_UNAVAILABLE" });
    }
    let drawn;
    try {
      drawn = await snapshot(projectId, { width, height, ...(path === undefined ? {} : { path }) });
    } catch (error) {
      const code = (error as { readonly code?: unknown }).code;
      const statusCode = (error as { readonly statusCode?: unknown }).statusCode;
      if (typeof code === "string" && /^PREVIEW_[A-Z_]{1,60}$/u.test(code) && typeof statusCode === "number") {
        throw Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
      }
      throw error;
    }
    await reply.header("Cache-Control", "no-store").send({ snapshot: { path: drawn.path, width: drawn.width, height: drawn.height,
      image: Buffer.from(drawn.png).toString("base64"), elements: drawn.elements } });
  });

  // Opening an existing tab should not displace a Node server, a review or an unchanged session.
  server.post("/phase5/delivery-preview/latest", async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, ["projectId"]);
    const projectId = identifier(body["projectId"]);
    await authorize(request, dependencies, projectId);
    const observed = dependencies.supervisor.observe(projectId);
    const result = ["absent", "stopped", "failed"].includes(observed.state)
      ? await dependencies.supervisor.start(projectId) : await dependencies.refreshVerified?.(projectId);
    await reply.send(result ?? dependencies.supervisor.observe(projectId));
  });

  // A local playtest can only name the pending approval. Never accept a URL, path, revision or command.
  server.post("/phase5/delivery-preview/review", async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, ["projectId", "approvalId"]);
    const projectId = identifier(body["projectId"]);
    const approvalId = identifier(body["approvalId"]);
    await authorize(request, dependencies, projectId);
    const result = await dependencies.review?.(projectId, approvalId);
    if (result === undefined) {
      throw Object.assign(new Error("DELIVERY_PREVIEW_REVIEW_UNAVAILABLE"), {
        statusCode: 409, orchestraReasonCode: "DELIVERY_PREVIEW_REVIEW_UNAVAILABLE",
      });
    }
    await reply.send(result);
  });

  server.post("/phase5/delivery-preview/node", async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, ["projectId", "descriptor"]);
    const projectId = identifier(body["projectId"]);
    const descriptor = nodeDescriptor(body["descriptor"]);
    await authorize(request, dependencies, projectId);
    await reply.send(
      await dependencies.supervisor.publishNodeWeb(projectId, descriptor),
    );
  });

  for (const operation of ["start", "restart", "stop"] as const) {
    server.post(
      `/phase5/delivery-preview/${operation}`,

      async (request, reply) => {
        const body = object(request.body);
        exactKeys(body, ["projectId"]);
        const projectId = identifier(body["projectId"]);
        await authorize(request, dependencies, projectId);
        const projection: DeliveryPreviewProjection =
          await dependencies.supervisor[operation](projectId);
        await reply.send(projection);
      },
    );
  }

}

/** Validate the declared Node package script and preview/readiness routes without accepting arbitrary launch commands. */
function nodeDescriptor(value: unknown): NodeWebDeliveryPreviewDeclaration {
  const item = object(value);
  exactKeys(item, [
    "kind",
    "packageRoot",
    "packageScript",
    "initialRoute",
    "readinessPath",
    "expectedStatusClass",
  ]);
  if (
    item["kind"] !== "nodeWeb" ||
    typeof item["packageRoot"] !== "string" ||
    !relativeDescriptorPath(item["packageRoot"]) ||
    typeof item["packageScript"] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/u.test(item["packageScript"]) ||
    typeof item["initialRoute"] !== "string" ||
    !descriptorRoute(item["initialRoute"]) ||
    typeof item["readinessPath"] !== "string" ||
    !descriptorRoute(item["readinessPath"]) ||
    (item["expectedStatusClass"] !== 2 && item["expectedStatusClass"] !== 3)
  ) {
    throw invalid();
  }
  return {
    kind: "nodeWeb",
    packageRoot: item["packageRoot"],
    packageScript: item["packageScript"],
    initialRoute: item["initialRoute"],
    readinessPath: item["readinessPath"],
    expectedStatusClass: item["expectedStatusClass"],
  };
}

/** Allow the package root or bounded relative package directories without traversal or platform path separators. */
function relativeDescriptorPath(value: string): boolean {
  return value === "." ||
    (value.length <= 256 &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      value.split("/").every((segment) =>
        segment !== "" && segment !== "." && segment !== ".." &&
        /^[A-Za-z0-9._@-]+$/u.test(segment)
      ));
}

/** Require a local absolute route without authority prefixes, query/fragment parts or dot segments. */
function descriptorRoute(value: string): boolean {
  return value.length > 0 && value.length <= 512 && value.startsWith("/") &&
    !value.startsWith("//") && !value.includes("\\") &&
    !value.includes("?") && !value.includes("#") &&
    !value.split("/").some((segment) => segment === "." || segment === "..");
}

/** Resolve project access before observing or changing its supervised preview. */
async function authorize(
  request: FastifyRequest,
  dependencies: DeliveryPreviewRouteDependencies,
  projectId: string,
): Promise<void> {
  if (
    !(await dependencies.authorizer.authorize({
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      projectId,
    }))
  ) {
    throw notFound();
  }
}

/** Require an object command/query before extracting preview controls. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Require precisely the descriptor or operation fields so ignored options cannot imply unsupported behavior. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw invalid();
  }
}

/** ADR-498: a Preview pane's width or height in whole pixels, as the browser draws it. */
function dimension(value: unknown): number {
  const number = typeof value === "string" && /^[1-9][0-9]{2,3}$/u.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < 200 || number > 4096) throw invalid();
  return number;
}

/** ADR-498: the WebView document's path: a bounded absolute path with no query, fragment or step up a folder. */
function pagePath(value: unknown): string {
  if (typeof value !== "string" || !/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,511}$/u.test(value) || value.startsWith("//")
    || value.split("/").some((segment) => segment === "." || segment === "..")) throw invalid();
  return value;
}

/** Validate a bounded project identifier before addressing the preview supervisor. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Report malformed preview declarations or commands as a stable request error. */
function invalid(): Error {
  return Object.assign(new Error("DELIVERY_PREVIEW_REQUEST_INVALID"), {
    statusCode: 400,
    orchestraReasonCode: "DELIVERY_PREVIEW_REQUEST_INVALID",
  });
}

/** Hide preview state when the caller lacks access to the project. */
function notFound(): Error {
  return Object.assign(new Error("DELIVERY_PREVIEW_NOT_FOUND"), {
    statusCode: 404,
  });
}
