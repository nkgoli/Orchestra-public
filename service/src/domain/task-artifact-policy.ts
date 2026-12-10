/** Preview inputs are validated by the output/Preview boundary, independently of result policy. */
export function validPreviewArtifactPolicy(_action: string | undefined, policy: string | undefined): boolean {
  return policy === undefined || policy === "projectOutput" || policy === "evidenceOnly" || policy === "workspaceChanges";
}
