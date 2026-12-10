/** ADR-353: native archive picks as single-use grants, without touching the file system. */
export class FakeProjectArchiveSelections {
  #grants = new Map();
  #next = 0;

  async select(input) {
    if (!/\.orchestra-project$/iu.test(input.selectedPath ?? "")) throw invalid();
    const selectionId = `archive-selection:${++this.#next}`;
    this.#grants.set(selectionId, { ...input });
    return { selectionId, label: input.selectedPath.split(/[\\/]/u).at(-1), mode: input.mode };
  }

  claim(selectionId, tenantId, subjectId, mode) {
    const grant = this.#grants.get(selectionId);
    if (grant === undefined || grant.tenantId !== tenantId || grant.subjectId !== subjectId || grant.mode !== mode) throw invalid();
    this.#grants.delete(selectionId);
    return grant.selectedPath;
  }
}

function invalid() {
  return Object.assign(new Error("PROJECT_ARCHIVE_SELECTION_INVALID"), { statusCode: 400, orchestraReasonCode: "PROJECT_ARCHIVE_SELECTION_INVALID" });
}
