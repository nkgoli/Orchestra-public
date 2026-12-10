/** Keep build-input cache metadata outside the installed runtime identity. */
import { createHash } from "node:crypto";
import { validateRuntimePackManifest } from "./runtime-pack-format.mjs";

/** Retain exact manifest bytes when only the build-input digest changed. */
export function unchangedRuntimeManifest(previousBytes, next) {
  validateRuntimePackManifest(next, false);
  if (previousBytes !== undefined) {
    try {
      const previous = JSON.parse(previousBytes);
      validateRuntimePackManifest(previous, false);
      const payload = ({ sourceDigest: _sourceDigest, ...content }) => content;
      if (JSON.stringify(payload(previous)) === JSON.stringify(payload(next))) return previousBytes;
    } catch { /* Missing or malformed prior output is rebuilt from the validated payload. */ }
  }
  return `${JSON.stringify(next)}\n`;
}

/** Bind a preparation cache hit to the exact manifest bytes and current build inputs. */
export function runtimePreparationReceipt(sourceDigest, manifestBytes) {
  return {
    schemaVersion: "orchestra.runtime-preparation.v1",
    sourceDigest,
    manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
  };
}

/** Legacy staged output may use its manifest's input digest until its first refresh. */
export function runtimePreparationMatches(sourceDigest, manifestBytes, receipt) {
  if (receipt === undefined) return JSON.parse(manifestBytes).sourceDigest === sourceDigest;
  const expected = runtimePreparationReceipt(sourceDigest, manifestBytes);
  return receipt?.schemaVersion === expected.schemaVersion &&
    receipt.sourceDigest === expected.sourceDigest &&
    receipt.manifestSha256 === expected.manifestSha256;
}
