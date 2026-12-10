/** Admit current service canvas proposals only when opening them will not interrupt an active edit, selection, pinned view or modal. */
import type { CanvasProjection } from "./canvas.js";

/** Require proposal coordinates to match the projection and suppress already-presented generations or active user interaction. */
export function canvasAutoOpenDecision(input: {
  readonly projection: CanvasProjection;
  readonly pinned: boolean;
  readonly lastKey?: string;
  readonly modalOpen: boolean;
}): { readonly key: string; readonly occupancy: "compact" | "expanded" } | undefined {
  const { envelope, proposal } = input.projection;
  if (proposal === undefined) return undefined;
  const key = `${envelope.viewKind}:${proposal.subjectId}:${envelope.projectionGeneration}`;
  const active = document.activeElement;
  const selection = document.getSelection?.();
  if (
    !proposal.current ||
    proposal.viewKind !== envelope.viewKind ||
    proposal.projectionGeneration !== envelope.projectionGeneration ||
    !envelope.subjectIds.includes(proposal.subjectId) ||
    !envelope.sourceCoordinates.includes(proposal.sourceCoordinate) ||
    input.pinned ||
    input.lastKey === key ||
    input.modalOpen ||
    (selection != null && !selection.isCollapsed) ||
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.isContentEditable)
  ) return undefined;
  return { key, occupancy: proposal.preferredOccupancy };
}
