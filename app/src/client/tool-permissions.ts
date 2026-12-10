/** Read and control live native permissions over the authenticated local service. */
import { parseProjectToolPermissionState, type ProjectToolPermissionState, type ToolPermissionDecision,
  type ToolPermissionReceipt } from "@orchestra/schemas/wire/tool-permissions";
import type { ConnectionBootstrap } from "../shell/ports.js";

export class ToolPermissionsClient {
  readonly #url: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  constructor(bootstrap: ConnectionBootstrap, projectId: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#url = new URL("/projects/" + encodeURIComponent(projectId) + "/tool-permissions", bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImpl;
  }

  /** A missing endpoint belongs to an older service. */
  async list(signal: AbortSignal): Promise<ProjectToolPermissionState | undefined> {
    const url = new URL(this.#url);
    url.searchParams.set("includeAutoApprovals", "1");
    const response = await this.#fetch(url, { signal, cache: "no-store", credentials: "omit", redirect: "error",
      headers: { Accept: "application/json", "X-Orchestra-Session": this.#session } });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error("TOOL_PERMISSION_LIST_UNAVAILABLE");
    return parseProjectToolPermissionState(await response.json());
  }

  decide(permissionId: string, decision: ToolPermissionDecision, signal: AbortSignal): Promise<ToolPermissionReceipt> {
    return this.#post(permissionId, "decision", signal, JSON.stringify({ decision }));
  }

  stopAutoApproval(permissionId: string, signal: AbortSignal): Promise<ToolPermissionReceipt> {
    return this.#post(permissionId, "auto-approval/stop", signal);
  }

  async #post(permissionId: string, action: string, signal: AbortSignal, body?: string): Promise<ToolPermissionReceipt> {
    const url = new URL(this.#url);
    url.pathname += "/" + encodeURIComponent(permissionId) + "/" + action;
    const response = await this.#fetch(url, { signal, method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
      headers: { Accept: "application/json", "X-Orchestra-Session": this.#session, "Idempotency-Key": permissionId,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body }) });
    if (!response.ok) throw new Error("TOOL_PERMISSION_DECISION_UNAVAILABLE");
    const receipt = await response.json() as { readonly status?: unknown };
    if (receipt.status !== "recorded" && receipt.status !== "expired" && receipt.status !== "conflict" && receipt.status !== "stale") {
      throw new Error("TOOL_PERMISSION_DECISION_UNAVAILABLE");
    }
    return receipt.status;
  }
}
