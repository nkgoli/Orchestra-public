/** Copy a bounded JSON snapshot from a Task's existing isolated Preview. The browser never receives a
 * URL, session or cookie. Only the supervisor can supply the exact attempt's capability. */
import { createHash } from "node:crypto";
import { get } from "node:http";
import type { BrowserScenario, DeliveryPreviewProjection } from "../../ports/index.js";

const routes: Record<BrowserScenario, readonly string[]> = {
  quiz: ["api/questions", "api/quiz"], dog: ["api/game", "api/level"],
  aquarium: ["api/fish", "api/turtles"], koi: ["api/pond", "api/fish"],
};
const capability = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/orchestra-preview\/([a-zA-Z0-9_-]{32})\/$/u;
const limit = 128 * 1024;

/** Recognize only literal same-origin fetch calls with default GET semantics, never route options or query strings. */
export function replayReads(scenario: BrowserScenario, bundle: readonly [string, Uint8Array][]): string[] {
  const requested = new Set<string>();
  for (const [path, bytes] of bundle) {
    if (!/\.(?:html?|m?js)$/iu.test(path)) continue;
    const text = Buffer.from(bytes).toString("utf8");
    for (const match of text.matchAll(/\bfetch\s*\(\s*(['"\x60])\/(api\/[a-z]+)\1\s*\)/gu)) {
      if (routes[scenario].includes(match[2]!)) requested.add(match[2]!);
    }
  }
  return [...requested].sort();
}

function ready(state: DeliveryPreviewProjection, projectId: string) {
  const descriptor = state.descriptor;
  return state.projectId === projectId && state.state === "ready" && Number.isSafeInteger(state.sessionGeneration) &&
    state.sessionGeneration > 0 && descriptor?.kind === "nodeWeb" &&
    ["containerStrong", "microvmHardened"].includes(descriptor.effectiveIsolationProfile) &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(descriptor.isolationMechanism);
}

// Match DeliveryPreviewSupervisor.revisionFor exactly, including every backend file. A
// partial or truncated file inventory cannot authorize reads from a different build.
function revision(files: readonly string[], verified: ReadonlyMap<string, Uint8Array>) {
  if (files.length !== verified.size || files.length > 64) return;
  const hash = createHash("sha256");
  for (const [index, path] of files.entries()) {
    const bytes = verified.get(path);
    if (!bytes || (index && files[index - 1]! >= path)) return;
    hash.update(String(Buffer.byteLength(path)) + ":" + path + ":" + bytes.byteLength + ":").update(bytes);
  }
  return hash.digest("hex");
}

/** Fetch one bounded public data response. No proxy settings, redirects, cookies or credentials are inherited. */
async function readJson(port: number, token: string, path: string, signal: AbortSignal): Promise<Buffer | undefined> {
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    get({ hostname: "127.0.0.1", port, agent: false, signal, path: "/orchestra-preview/" + token + "/" + path,
      headers: { accept: "application/json" } }, resolve).once("error", reject);
  });
  try {
    if (response.statusCode !== 200 || response.headers.location || response.headers["content-encoding"] ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(response.headers["content-type"] ?? "") ||
        Number(response.headers["content-length"] ?? 0) > limit) return;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response) {
      total += chunk.length;
      if (total > limit) return;
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data), (key, item) => {
      if (/secret|password|passphrase|cookie|session|token|credential|authorization|(?:api|private)[_-]?key/iu.test(key) ||
          key.includes(token) || (typeof item === "string" && (item.includes(token) || /\bBearer\s+/iu.test(item)))) {
        throw new Error("PRIVATE_PREVIEW_RESPONSE");
      }
      return item;
    });
    return value && typeof value === "object" ? data : undefined;
  } finally {
    response.destroy();
  }
}

/** Return in-memory JSON and a digest bound to this generation, or no proof after any mismatch or timeout. */
export async function captureReplayReads(projectId: string, observe: () => DeliveryPreviewProjection,
  verified: ReadonlyMap<string, Uint8Array>, requested: readonly string[], remaining: number) {
  const first = observe();
  const match = capability.exec(first.url ?? "");
  const port = Number(match?.[1]);
  if (!ready(first, projectId) || !match || port < 1024 || port > 65535 || !first.descriptor?.outputRevision ||
      revision(first.files, verified) !== first.descriptor.outputRevision ||
      requested.some(path => !Object.values(routes).some(list => list.includes(path)) || verified.has(path))) return;
  const current = () => {
    const next = observe();
    return ready(next, projectId) && next.sessionGeneration === first.sessionGeneration && next.url === first.url &&
      next.descriptor?.outputRevision === first.descriptor?.outputRevision;
  };
  const hash = createHash("sha256").update(JSON.stringify([first.sessionGeneration, first.descriptor.outputRevision]));
  const files: [string, Uint8Array][] = [];
  const signal = AbortSignal.timeout(3_000);
  for (const path of requested) {
    if (!current()) return;
    const bytes = await readJson(port, match[2]!, path, signal).catch(() => undefined);
    if (!bytes || bytes.byteLength > remaining || !current()) return;
    remaining -= bytes.byteLength;
    hash.update(JSON.stringify([path, bytes.byteLength])).update(bytes);
    files.push([path, bytes]);
  }
  return { files, current, serverDigest: "sha256:" + hash.digest("hex") };
}
