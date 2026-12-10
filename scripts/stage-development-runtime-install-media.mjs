#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import {
  sha256File,
  validateRuntimePackManifest,
} from "../service/scripts/runtime-pack-format.mjs";

/**
 * Put exact local packs in a Development package's `runtime-packs` folder, beside the
 * executable. ADR-329: the first launch installs the agent tools from them through the same
 * verification as a download. `windows-msix.mjs --development` calls this.
 */
export async function stageDevelopmentRuntimeInstallMedia({
  manifestPath,
  packRoot,
  installerDirectory,
}) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  validateRuntimePackManifest(manifest, false);
  const destination = path.join(installerDirectory, "runtime-packs");
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: false });

  for (const pack of manifest.packs) {
    const source = path.join(packRoot, pack.fileName);
    const sourceMetadata = await stat(source);
    if (
      !sourceMetadata.isFile() ||
      sourceMetadata.size !== pack.sizeBytes ||
      (await sha256File(source)) !== pack.sha256
    ) {
      throw new Error(`RUNTIME_DEPENDENCY_PACK_INVALID:${pack.id}`);
    }
    const target = path.join(destination, pack.fileName);
    await copyFile(source, target);
    if ((await sha256File(target)) !== pack.sha256) {
      throw new Error(`RUNTIME_DEPENDENCY_PACK_COPY_INVALID:${pack.id}`);
    }
  }
  return destination;
}
