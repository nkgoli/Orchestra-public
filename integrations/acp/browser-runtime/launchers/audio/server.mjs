/** Start the audio component without installing engines. Use the verified video cache for voice and Ogg. */
import { serveCreationTools } from "../creation-server.mjs";
import { audioTools, createAudioTools } from "./tools.mjs";

serveCreationTools({
  name: "orchestra-audio-creation", cacheFolder: "video-tools", configurationError: "AUDIO_CONFIGURATION_INVALID",
  tools: audioTools, createTools: createAudioTools,
});
