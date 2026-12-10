/** Separately runnable ADR-345 gateway; TLS terminates at a trusted proxy and no content is written to disk. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRemoteChatGateway } from "../../transport/index.js";

/** Compose real entropy and timers only at the entry point; callers/tests inject the same ports. */
export async function startRemoteChatGateway(environment: NodeJS.ProcessEnv = process.env) {
  const publicOrigin = environment.ORCHESTRA_REMOTE_CHAT_PUBLIC_ORIGIN;
  const enrollmentKey = await configuredEnrollmentKey(environment);
  if (publicOrigin === undefined || enrollmentKey === undefined || enrollmentKey.length < 32 || enrollmentKey.length > 256 || /\s/u.test(enrollmentKey)) {
    throw new Error("REMOTE_CHAT_CONFIGURATION_REQUIRED");
  }
  const port = Number(environment.ORCHESTRA_REMOTE_CHAT_PORT ?? "8787");
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("REMOTE_CHAT_PORT_INVALID");
  const host = environment.ORCHESTRA_REMOTE_CHAT_HOST ?? "127.0.0.1";
  const staticRoot = resolve(environment.ORCHESTRA_REMOTE_CHAT_STATIC_ROOT ?? fileURLToPath(new URL("../../../../app/dist", import.meta.url)));
  const enrollmentDigest = createHash("sha256").update(enrollmentKey).digest();
  const app = await buildRemoteChatGateway({
    publicOrigin, allowInsecureLoopback: environment.ORCHESTRA_REMOTE_CHAT_ALLOW_INSECURE_LOOPBACK === "1",
    authorizeEnrollment: credential => timingSafeEqual(enrollmentDigest, createHash("sha256").update(credential).digest()),
    ids: { nextId: () => randomUUID() },
    secrets: { token: () => randomBytes(32).toString("base64url"), digest: token => createHash("sha256").update(token).digest("hex") },
    clock: { now: () => Date.now(), schedule(callback, delayMs) { const timer = setTimeout(callback, delayMs); timer.unref(); return () => clearTimeout(timer); } },
    async loadAsset(pathname) {
      const file = resolve(staticRoot, `.${pathname}`);
      if (!file.startsWith(`${staticRoot}/`) && !file.startsWith(`${staticRoot}\\`)) return undefined;
      try { return { contentType: assetType(pathname), bytes: await readFile(file) }; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    },
  });
  try { await app.listen({ host, port }); } catch (error) { await app.close(); throw error; }
  return app;
}

/** ADR-368: the key comes from the host's secret binding, as a variable or as a mounted secret file, never both. */
async function configuredEnrollmentKey(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const file = environment.ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY_FILE;
  if (file === undefined) return environment.ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY;
  if (environment.ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY !== undefined) throw new Error("REMOTE_CHAT_CONFIGURATION_REQUIRED");
  let text: string;
  try { text = await readFile(file, "utf8"); } catch { throw new Error("REMOTE_CHAT_CONFIGURATION_REQUIRED"); }
  // A secret file usually ends with one line break, which is not part of the key.
  return text.replace(/\r?\n$/u, "");
}

/** Only build-owned files selected by the transport can reach this content-type map. */
function assetType(pathname: string): string {
  const extension = pathname.slice(pathname.lastIndexOf(".") + 1);
  const types: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8",
    css: "text/css; charset=utf-8", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
    webp: "image/webp", woff: "font/woff", woff2: "font/woff2", ico: "image/x-icon" };
  return types[extension] ?? "application/octet-stream";
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startRemoteChatGateway().then(app => {
    const stop = () => { void app.close().then(() => { process.exitCode = 0; }); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    process.stdout.write("Remote chat gateway ready\n");
  }).catch(() => { process.stderr.write("Remote chat gateway failed to start\n"); process.exitCode = 1; });
}
