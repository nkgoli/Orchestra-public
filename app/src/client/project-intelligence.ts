import { parseProjectIntelligence } from "@orchestra/schemas/wire/project-intelligence";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { readResponseBytes, serviceRead } from "./service-read.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** A bounded local-session read. Never load the project history into a hidden tab. */
export function readIntelligence(connection: Pick<ConnectionBootstrap, "serviceBaseUrl" | "sessionAuthorization">,
  projectId: string, signal: AbortSignal) {
  return serviceRead(async readSignal => {
    const url = new URL("/projects/" + encodeURIComponent(projectId) + "/intelligence", connection.serviceBaseUrl);
    const response = await fetch(url, { signal: readSignal, credentials: "omit", cache: "no-store", redirect: "error",
      headers: { Accept: "application/json", "X-Orchestra-Session": connection.sessionAuthorization } });
    if (!response.ok || response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "PROJECT_INTELLIGENCE_UNAVAILABLE");
    }
    const bytes = await readResponseBytes(response, 1_048_576, "PROJECT_INTELLIGENCE_INVALID", readSignal);
    return parseProjectIntelligence(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), projectId);
  }, "COCKPIT_TRANSPORT_FAILED", signal);
}
