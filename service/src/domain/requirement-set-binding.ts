/** Immutable tenant/project and approved Requirement Set coordinates carried by dependent work; content hash and ordinal prevent silent rebinding. */
export interface ApprovedRequirementSetBinding {
  readonly tenantId: string;
  readonly projectId: string;
  readonly requirementSetId: string;
  readonly requirementSetVersionId: string;
  readonly requirementSetOrdinal: number;
  readonly requirementSetContentHash: string;
}
