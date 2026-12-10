/** Coordinate local canvas visibility, pinning and proposal presentation. Opening a canvas or evidence coordinate does not dispatch project work. */
import { useEffect, useMemo, useState } from "react";

import type {
  CanvasOccupancy,
  CanvasProjection,
  CanvasViewKind,
} from "../core/canvas.js";
import { canvasTab, type WorkspaceTab } from "../core/workspace-tabs.js";
import {
  DEFAULT_CANVAS_WIDTH,
  clampCanvasWidth,
} from "./workspace-pane-layout.js";

/** UI-150/UI-154/UI-159: local presentation only; never dispatches project work. */
export function useContextualWorkspace(input: {
  readonly projectId: string;
  readonly canvases?: readonly CanvasProjection[];
  readonly initialWidth?: number;
  readonly initiallyCollapsed?: boolean;
  readonly dialogOpen: boolean;
  readonly openTab: (tab: WorkspaceTab) => void;
  readonly openEvidence: (coordinate: string) => void;
  readonly openRoute: (route: string) => void;
}) {
  const projections = useMemo(
    () => input.canvases ?? [],
    [input.canvases],
  );
  const [width, setWidth] = useState(
    clampCanvasWidth(input.initialWidth ?? DEFAULT_CANVAS_WIDTH),
  );
  const [collapsed, setCollapsed] = useState(input.initiallyCollapsed ?? false);
  const [pinned, setPinned] = useState(false);
  const [lastProposal, setLastProposal] = useState<string>();

  useEffect(() => {
    const proposed = projections.find(({ proposal }) => proposal !== undefined);
    if (proposed === undefined) return;
    let current = true;
    void import("../core/canvas-auto-open.js").then(({ canvasAutoOpenDecision }) => {
      const decision = canvasAutoOpenDecision({
        projection: proposed,
        pinned,
        ...(lastProposal === undefined ? {} : { lastKey: lastProposal }),
        modalOpen: input.dialogOpen,
      });
      if (!current || decision === undefined) return;
      input.openTab(canvasTab(proposed.envelope.viewKind));
      setCollapsed(false);
      setWidth(decision.occupancy === "expanded" ? 720 : DEFAULT_CANVAS_WIDTH);
      setLastProposal(decision.key);
    });

    return () => { current = false; };
  }, [input.dialogOpen, input.openTab, lastProposal, pinned, projections]);

  /** Open the selected canvas and remember its current proposal generation so it is not immediately proposed again. */
  function open(viewKind: CanvasViewKind): void {
    const projection = projections.find(({ envelope }) => envelope.viewKind === viewKind);
    if (projection?.proposal !== undefined) {
      setLastProposal(
        `${viewKind}:${projection.proposal.subjectId}:${projection.envelope.projectionGeneration}`,
      );
    }
    input.openTab(canvasTab(viewKind));
    setCollapsed(false);
  }

  /** Map the requested occupancy to local visibility and the standard compact or expanded width. */
  function setOccupancy(occupancy: CanvasOccupancy): void {
    if (occupancy === "hidden") {
      setCollapsed(true);
      return;
    }
    setCollapsed(false);
    setWidth(occupancy === "expanded" ? 720 : DEFAULT_CANVAS_WIDTH);
  }

  /** Route evidence references through the evidence callback and other source coordinates through the project-scoped route. */
  function openCoordinate(coordinate: string): void {
    if (coordinate.startsWith("evidence:")) {
      input.openEvidence(coordinate);
      return;
    }
    input.openRoute(
      `/project/${encodeURIComponent(input.projectId)}/source/${encodeURIComponent(coordinate)}`,
    );
  }

  return {
    projections,
    width,
    setWidth,
    collapsed,
    setCollapsed,
    pinned,
    setPinned,
    open,
    setOccupancy,
    openCoordinate,
  };
}
