/** Start an isolated local 3D session. Discovery never installs tools or contacts providers. */
import { serveCreationTools } from "../creation-server.mjs";
import { sceneTools } from "./scene.mjs";
import { createSceneTools } from "./tools.mjs";

// Only the private Task launcher opens stdin. Catalog sessions never wait for input.
async function readSceneInputs() {
  const expected = process.env.ORCHESTRA_SCENE_INPUTS_STDIN;
  delete process.env.ORCHESTRA_SCENE_INPUTS_STDIN;
  if (expected !== "1") return [];
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error("THREE_D_CONFIGURATION_INVALID");
    chunks.push(chunk);
  }
  const grants = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(grants) || grants.length > 128) throw new Error("THREE_D_CONFIGURATION_INVALID");
  return grants;
}

const sceneInputs = await readSceneInputs();
serveCreationTools({
  name: "orchestra-3d-creation", cacheFolder: "three-d-cache", configurationError: "THREE_D_CONFIGURATION_INVALID",
  tools: sceneTools,
  createTools: options => createSceneTools({ ...options, sceneInputs: options.outputRoot ? sceneInputs : [] }),
});
