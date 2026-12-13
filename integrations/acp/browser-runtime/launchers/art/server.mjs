/** Start a private 2D art session. Tool discovery does not launch Chromium or install anything. */
import { serveCreationTools } from "../creation-server.mjs";
import { artTools, createArtTools } from "./tools.mjs";

serveCreationTools({
  name: "orchestra-art-creation", cacheFolder: "art-cache", configurationError: "ART_CONFIGURATION_INVALID",
  tools: artTools, createTools: createArtTools,
});
