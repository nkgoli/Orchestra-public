import { parseLibraryItems, parseLibraryView, type LibraryCollections, type LibraryKind, type LibraryView } from "@orchestra/schemas/wire/project-library";
import type { ConnectionBootstrap } from "../shell/ports.js";

/** Read only when the relevant sheet opens. A save always fences the version the human saw. */
export async function projectLibrary<K extends LibraryKind>(
  connection: ConnectionBootstrap, projectId: string, kind: K, signal: AbortSignal,
  edit?: { view: LibraryView<K>; items: LibraryCollections[K] },
): Promise<LibraryView<K>> {
  const url = new URL("/projects/" + encodeURIComponent(projectId) + "/library/" + kind, connection.serviceBaseUrl);
  if (edit && (edit.view.projectId !== projectId || edit.view.collection !== kind)) throw new Error("PROJECT_LIBRARY_CHANGED");
  const key = edit ? crypto.randomUUID() : undefined;
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]), credentials: "omit", cache: "no-store", redirect: "error",
    headers: { Accept: "application/json", "X-Orchestra-Session": connection.sessionAuthorization,
      ...(key ? { "Content-Type": "application/json", "Idempotency-Key": key } : {}) },
    ...(edit ? { method: "PUT", body: JSON.stringify({ expectedVersion: edit.view.version, idempotencyKey: key,
      items: parseLibraryItems(kind, edit.items) }) } : { method: "GET" }),
  });
  if (response.status === 409) throw new Error("PROJECT_LIBRARY_CHANGED");
  if (!response.ok) throw new Error("PROJECT_LIBRARY_UNAVAILABLE");
  return parseLibraryView(kind, projectId, await response.json());
}
