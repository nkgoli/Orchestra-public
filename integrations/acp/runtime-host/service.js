/** Consume the launcher's one-use configuration file and start the independently supervised ACP HTTP service. */
import { readFile, unlink } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { startRuntimeService } from "./runtime-service.js";

const configuration = process.argv[2];
if (!configuration || !isAbsolute(configuration))
  throw new Error("ACP_RUNTIME_SERVICE_CONFIGURATION_INVALID");
const bytes = await readFile(configuration);
if (bytes.length > 256 * 1024)
  throw new Error("ACP_RUNTIME_SERVICE_CONFIGURATION_INVALID");
const config = JSON.parse(bytes.toString("utf8"));
// Remove launch material before accepting requests; retained execution state has its own store.
await unlink(configuration);
await startRuntimeService(config);
