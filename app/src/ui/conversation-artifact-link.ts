/** Project-local Markdown coordinates select an authenticated artifact read, never a filesystem or browser destination. */
import type { ProjectArtifactCitation } from "../core/workspace-tabs.js";

const CATALOG_ID = /^(input|report|diagram|design|deliverable):([A-Za-z0-9][A-Za-z0-9._:@-]{0,127})$/u;
const REPORT_FILE = /^(?:\.\/|\/)?Reports\/([a-fA-F0-9]{64})\.md$/u;

/** Admit only existing catalog citations and content-addressed report aliases; the service still authorizes the addressed project. */
export function conversationArtifactLink(value: string): ProjectArtifactCitation | undefined {
  if (value.length > 8192 || /[\s\u0000-\u001f\u007f]/u.test(value)) return undefined;
  const report = REPORT_FILE.exec(value);
  if (report !== null) return { id: `report-file:${report[1]!.toLowerCase()}` };
  if (value.startsWith("Artifacts/")) {
    const [id, ...parts] = value.slice("Artifacts/".length).split("/");
    if (id === undefined || !CATALOG_ID.test(id)) return undefined;
    if (parts.length === 0) return { id };
    if (!id.startsWith("deliverable:")) return undefined;
    let segments: string[];
    try { segments = parts.map(part => decodeURIComponent(part)); } catch { return undefined; }
    if (segments.some(part => !part.trim() || /[/\\:?#%\u0000-\u001f\u007f-\u009f\u2028\u2029]|[. ]$/u.test(part))) return undefined;
    const path = segments.join("/");
    return path.length <= 512 ? { id, path } : undefined;
  }
  return value.startsWith("report:") && CATALOG_ID.test(value) ? { id: value } : undefined;
}

/** A local text-file citation is only a selector for service-owned retained-Task resolution, never an OS-open destination. */
export function parseSavedFileReference(value: string): string | undefined {
  if (value.length === 0 || value.length > 4096 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) return undefined;
  if (/^file:\/\//iu.test(value) && !/^file:\/\/\//iu.test(value)) return undefined;
  let path: string;
  try { path = decodeURIComponent(value); } catch { return undefined; }
  // Layered escaping, query/fragment syntax and controls cannot change a selector after admission.
  if (path.length > 4096 || /%[a-f0-9]{2}|[?#\u0000-\u001f\u007f-\u009f\u2028\u2029]/iu.test(path)) return undefined;
  if (/^file:\/\//iu.test(path)) {
    if (!/^file:\/\/\//iu.test(path)) return undefined; // Empty authority only: no host, userinfo or UNC share.
    path = path.slice("file://".length);
    if (/^\/[A-Za-z]:/u.test(path)) path = path.slice(1);
  }
  const drive = /^[A-Za-z]:[\\/]/u.test(path);
  if (!drive && (!path.startsWith("/") || path.includes("\\"))) return undefined;
  path = path.replaceAll("\\", "/");
  if (path.startsWith("//") || !/\.(?:md|markdown|txt)$/iu.test(path)) return undefined;
  const segments = path.slice(drive ? 3 : 1).split("/");
  if (segments.some(part => part.length === 0 || /^[. ]+$/u.test(part) ||
      drive && (part.includes(":") || /[. ]$/u.test(part)))) return undefined;
  return path;
}
