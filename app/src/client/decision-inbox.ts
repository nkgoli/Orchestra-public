import { parseProjectDecisionInbox, type ProjectDecisionInbox } from "@orchestra/schemas/wire/tool-permissions";
import type { ConnectionBootstrap } from "../shell/ports.js";

/** On demand only. One slow or unavailable project must not hide the other projects' decisions. */
export async function readDecisionInboxes(bootstrap: ConnectionBootstrap, ids: readonly string[], signal: AbortSignal,
  receive: (id: string, inbox?: ProjectDecisionInbox) => void, fetchImpl = globalThis.fetch.bind(globalThis)): Promise<void> {
  let index = 0;
  async function next() {
    while (!signal.aborted && index < ids.length) {
      const id = ids[index++]!;
      let inbox: ProjectDecisionInbox | undefined;
      try {
        const url = new URL("/projects/" + encodeURIComponent(id) + "/decision-inbox", bootstrap.serviceBaseUrl);
        const response = await fetchImpl(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
          credentials: "omit", cache: "no-store", redirect: "error",
          headers: { Accept: "application/json", "X-Orchestra-Session": bootstrap.sessionAuthorization } });
        if (response.ok) inbox = parseProjectDecisionInbox(await response.json(), id);
      } catch {
        // The sheet names unavailable projects separately from those without decisions.
      }
      if (!signal.aborted) receive(id, inbox);
    }
  }
  await Promise.all([next(), next()]);
}
