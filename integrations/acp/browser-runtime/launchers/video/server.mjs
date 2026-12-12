/** Start the optional video server without loading any renderer dependencies. */
import { serveCreationTools } from "../creation-server.mjs";
import { createVideoTools, videoTools } from "./tools.mjs";

serveCreationTools({
  name: "orchestra-video-creation", cacheFolder: "video-tools", configurationError: "VIDEO_CONFIGURATION_INVALID",
  tools: videoTools, createTools: createVideoTools,
});
