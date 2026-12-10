/** Remove only the service-relative dist directory before compilation so stale modules cannot survive a build. */

import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distRoot = join(serviceRoot, "dist");

if (dirname(distRoot) !== serviceRoot || distRoot === serviceRoot) {
  throw new Error("SERVICE_DIST_PATH_INVALID");
}

rmSync(distRoot, { recursive: true, force: true });
