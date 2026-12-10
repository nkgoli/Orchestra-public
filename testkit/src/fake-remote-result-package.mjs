/** Remote result fixture: scripted worker snapshots without a real checkout. */

/** Detach remote result metadata and scripted outcomes. */
const clone = (value) => structuredClone(value);

/** Combine organization and project identity for snapshot keys. */
const scopeKey = (input) => [input.organizationId, input.projectId].join("\u0000");

/** Return explicitly staged worker snapshots without materializing a real checkout. */
export class FakeRemoteWorkerResultWorkspace {
  #snapshots = new Map();
  calls = [];

  /** Store copied result metadata and bytes for an exact scoped attempt. */
  setSnapshot(input, snapshot) {
    this.#snapshots.set([scopeKey(input), input.attemptId].join("\u0000"), copySnapshot(snapshot));
  }

  /** Record copied input files and return synthetic workspace coordinates from a configured snapshot. */
  materializeProjectPackage(input) {
    this.calls.push({
      kind: "materializeProjectPackage",
      organizationId: input.organizationId,
      projectId: input.projectId,
      attemptId: input.attemptId,
      files: input.files.map((file) => ({
        ...clone(file),
        bytes: new Uint8Array(file.bytes),
      })),
    });
    const snapshot = this.#snapshots.get([scopeKey(input), input.attemptId].join("\u0000"));
    if (snapshot === undefined) throw new Error("fake worker result snapshot not found");
    return {
      workspaceId: snapshot.workspaceId,
      workspaceManifestSha256: snapshot.workspaceManifestSha256,
      workspacePath: `C:\\fake-remote-workspaces\\${input.attemptId}`,
    };
  }

  /** Record the grant/package coordinates and return the copied scripted worker result. */
  captureResult(input) {
    this.calls.push({ kind: "captureResult", ...clone({
      organizationId: input.organizationId,
      projectId: input.projectId,
      attemptId: input.attemptId,
      grantSha256: input.grant.grantSha256,
      projectPackageSha256: input.projectPackage.manifestSha256,
    }) });
    const snapshot = this.#snapshots.get([scopeKey(input), input.attemptId].join("\u0000"));
    if (snapshot === undefined) throw new Error("fake worker result snapshot not found");
    return copySnapshot(snapshot);
  }
}

/** Detach result metadata and copy each present file body, preserving null bodies. */
function copySnapshot(snapshot) {
  return {
    ...clone(snapshot),
    entries: snapshot.entries.map((entry) => ({
      ...clone(entry),
      bytes: entry.bytes === null ? null : new Uint8Array(entry.bytes),
    })),
  };
}
