/** Bundled Studio. Listing tools does not open a browser, install dependencies or schedule work. */
import { serveCreationTools } from "../creation-server.mjs";
import { createStudioTools, studioTools } from "./tools.mjs";

serveCreationTools({
  name: "orchestra-studio-creation", cacheFolder: "studio", configurationError: "STUDIO_CONFIGURATION_INVALID",
  tools: studioTools, createTools: createStudioTools,
});
