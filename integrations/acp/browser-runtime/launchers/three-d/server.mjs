/** Start an isolated local 3D session. Discovery never installs tools or contacts providers. */
import { serveCreationTools } from "../creation-server.mjs";
import { sceneTools } from "./scene.mjs";
import { createSceneTools } from "./tools.mjs";

serveCreationTools({
  name: "orchestra-3d-creation", cacheFolder: "three-d-cache", configurationError: "THREE_D_CONFIGURATION_INVALID",
  tools: sceneTools, createTools: createSceneTools,
});
