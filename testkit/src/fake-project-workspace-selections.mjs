/** Deterministic native-selection custody fake; paths never enter returned receipts. */
export class FakeProjectWorkspaceSelections {
  selections = new Map();
  nextId = 0;
  fail = false;

  /** Store detached selection input and return a path-free deterministic selection receipt. */
  async select(input) {
    if (this.fail) throw new Error("PROJECT_WORKSPACE_SELECTION_INVALID");
    const selectionId = `workspace-selection:${++this.nextId}`;
    this.selections.set(selectionId, structuredClone(input));
    return { selectionId, label: "Selected folder", mode: input.mode };
  }

  /** Require matching tenant and subject before returning detached selection custody. */
  read(selectionId, tenantId, subjectId) {
    const value = this.selections.get(selectionId);
    if (this.fail || !value || value.tenantId !== tenantId || value.subjectId !== subjectId) throw new Error("PROJECT_WORKSPACE_SELECTION_INVALID");
    return structuredClone(value);
  }
  /** Bind the selection to one project, permitting replay for that same project. */
  claim(selectionId, tenantId, subjectId, projectId) {
    const value = this.read(selectionId, tenantId, subjectId);
    if (value.projectId !== undefined && value.projectId !== projectId) throw new Error("PROJECT_WORKSPACE_SELECTION_INVALID");
    value.projectId = projectId;
    this.selections.set(selectionId, value);
    return structuredClone(value);
  }
}
