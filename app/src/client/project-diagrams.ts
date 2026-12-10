/** ADR-315/UI-172: authenticated loopback client for project diagrams. Reads are parsed by the shared wire contract; the app never draws or edits a diagram's content itself. */
import { parseProjectDiagramView } from "@orchestra/schemas/wire/diagram";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { ProjectDiagramsPort } from "../core/project-diagrams.js";
import type { ProjectDiagramView } from "../core/project-diagrams.js";
import { serviceRequestFailure } from "./service-request-error.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;

/** Reads a diagram to draw it and removes one at the revision the human saw. */
export class ProjectDiagramClient implements ProjectDiagramsPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable fetch transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Read one diagram, at its latest revision or an earlier one, and require the view of the diagram and revision asked for. */
  async read(projectId: string, name: string, signal: AbortSignal, revision?: number): Promise<ProjectDiagramView> {
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) throw new Error("PROJECT_DIAGRAM_TARGET_INVALID");
    const response = await this.#request("GET", `${diagramPath(projectId, name)}${revision === undefined ? "" : `?revision=${revision}`}`, undefined, signal);
    const body = await response.json() as { readonly diagram?: unknown } | null;
    const diagram = parseProjectDiagramView(body?.diagram);
    if (diagram.name !== name || (revision !== undefined && diagram.revision !== revision)) throw new Error("PROJECT_DIAGRAM_INVALID");
    return diagram;
  }

  /** Remove one diagram at the revision shown and require the service's acceptance. */
  async remove(projectId: string, name: string, expectedRevision: number, idempotencyKey: string): Promise<number> {
    const response = await this.#request("POST", `${diagramPath(projectId, name)}/remove`, { expectedRevision, idempotencyKey });
    const value = await response.json() as { readonly accepted?: unknown; readonly revision?: unknown } | null;
    if (value?.accepted !== true || !Number.isSafeInteger(value.revision)) throw new Error("PROJECT_DIAGRAM_INVALID_RESPONSE");
    return value.revision as number;
  }

  /** Send one authenticated request, refusing redirects and caching; a refusal keeps only its diagram code. */
  async #request(method: "GET" | "POST", path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, response.status === 404 ? "DIAGRAM_NOT_FOUND" : await refusalCode(response));
    return response;
  }
}

/** Build a validated diagram path. */
function diagramPath(projectId: string, name: string): string {
  if (!IDENTIFIER.test(projectId) || !NAME.test(name)) throw new Error("PROJECT_DIAGRAM_TARGET_INVALID");
  return `/projects/${encodeURIComponent(projectId)}/diagrams/${name}`;
}

/**
 * The diagram's own typed refusal, such as DIAGRAM_REVISION_CONFLICT, names the failure. Only
 * that code family is admitted; any other code, title or detail in the error body is never
 * relayed into the app or its diagnostics.
 */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^DIAGRAM_[A-Z_]{2,48}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "PROJECT_DIAGRAM_REFUSED";
}
