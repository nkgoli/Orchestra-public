/** Authenticated, loopback-only transport shared by the local media creation tools. */
import { createServer } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { installHttpAuthentication, takeBearerToken } from "./http-auth.mjs";

/** Keep drafts across requests while binding each RPC to its own stateless MCP transport. */
export function serveCreationTools({ name, cacheFolder, configurationError, tools, createTools }) {
  installHttpAuthentication(takeBearerToken());
  const [state, port, scratch, chrome, playwrightCore, outputRoot] = process.argv.slice(2);
  if (![state, scratch, chrome, playwrightCore, ...(outputRoot ? [outputRoot] : [])].every(p => p && isAbsolute(p)) ||
      !/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error(configurationError);

  const images = process.env.ORCHESTRA_SCENE_INPUTS;
  delete process.env.ORCHESTRA_SCENE_INPUTS;
  const sceneInputs = name === "orchestra-3d-creation" && outputRoot && images ? JSON.parse(images) : [];
  if (!Array.isArray(sceneInputs) || sceneInputs.length > 128) throw new Error(configurationError);
  const inputs = process.env.ORCHESTRA_REVIEWED_VIDEO_INPUTS;
  delete process.env.ORCHESTRA_REVIEWED_VIDEO_INPUTS;
  const reviewedAssets = name === "orchestra-video-creation" && outputRoot && inputs ? JSON.parse(inputs) : [];
  // Local implementation Tasks can carry a larger approved library than a single storyboard uses.
  if (!Array.isArray(reviewedAssets) || reviewedAssets.length > 64) throw new Error(configurationError);
  process.chdir(state);
  const call = createTools({ cache: join(dirname(state), cacheFolder), scratch, chrome, playwrightCore, outputRoot, reviewedAssets, sceneInputs });
  const listener = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (request, response) => {
    const stop = status => { response.writeHead(status, { Connection: "close" }); response.end(); };
    if (request.url !== "/mcp" || request.headers.host !== "127.0.0.1:" + port || request.headers.origin) return stop(403);
    if (request.method !== "POST") return stop(405);
    try {
      let length = 0;
      const chunks = [];
      for await (const part of request) {
        length += part.length;
        if (length > 128 * 1024) return stop(413);
        chunks.push(part);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!body || Array.isArray(body) || typeof body !== "object") return stop(400);
      const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
      server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
        const result = await call(params.name, params.arguments, extra.signal);
        // Keep previews out of the text transcript. Image-capable clients receive a bounded
        // contact sheet and text-only clients can still read job progress and scene timing.
        const { previewJpeg, previewWav, ...summary } = result;
        const content = [{ type: "text", text: JSON.stringify(summary) }];
        if ((params.name === "video_status" || params.name === "art_status" || params.name === "scene_status") && typeof previewJpeg === "string") {
          content.push({ type: "image", mimeType: "image/jpeg", data: previewJpeg });
        }
        if (params.name === "audio_status" && typeof previewWav === "string") {
          content.push({ type: "audio", mimeType: "audio/wav", data: previewWav });
        }
        return { content, ...(result.code ? { isError: true } : {}) };
      });
      response.once("close", () => { void server.close().catch(() => undefined); });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch {
      if (!response.headersSent) stop(400);
      else response.end();
    }
  });
  listener.maxConnections = 16;
  listener.listen(Number(port), "127.0.0.1");
}
