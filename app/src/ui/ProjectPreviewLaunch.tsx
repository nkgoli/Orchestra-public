/** Provide an always-reachable Preview navigation action; opening the pane leaves readiness and lifecycle decisions to the service. */
import { FactoryIcon } from "./FactoryWorkspaceShared.js";

/** Navigation callback only; clicking does not itself authorize a preview runtime start. */
export interface ProjectPreviewLaunchProps {
  readonly onOpen: () => void;
}

/** UI-105/UI-159: navigation stays reachable; the opened pane shows service-owned readiness. ADR-409: an icon with its description. */
export default function ProjectPreviewLaunch({
  onOpen,
}: ProjectPreviewLaunchProps) {
  return (
    <button
      type="button"
      className="factory-chat__preview-launch"
      aria-label="Open Preview"
      data-tip="Open Preview: run what the team built"
      onClick={onOpen}
    >
      <FactoryIcon name="preview" size={16} />
    </button>
  );
}
