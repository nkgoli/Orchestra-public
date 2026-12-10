/** Coordinate the explicit project-deletion dialog and keep its candidate fixed while deletion is pending. */

import { useRef, useState, type ReactNode } from "react";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { ProjectSummary } from "../core/project-summary.js";
import { ProjectDeletionDialog } from "./ProjectDeletionDialog.js";

/** Expose one deletion candidate, its confirmation UI and a synchronous busy guard for navigation controls. */
export function useProjectDeletion(
  deleteProject: ProjectCockpitCommands["deleteProject"],
): {
  readonly candidateId: string | undefined;
  readonly confirmation: ReactNode;
  readonly pending: boolean;
  readonly isPending: () => boolean;
  readonly request: (project: ProjectSummary) => void;
  readonly clear: () => void;
} {
  const [candidate, setCandidate] = useState<ProjectSummary>();
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);

  /** Dismiss the candidate only when no deletion is in flight. */
  const clear = (): void => { if (!pendingRef.current) setCandidate(undefined); };
  return {
    candidateId: candidate?.id,
    pending,
    isPending: () => pendingRef.current,
    request: (project) => { if (!pendingRef.current) setCandidate(project); },
    clear,
    confirmation:
      candidate === undefined || deleteProject === undefined ? null : (
        <ProjectDeletionDialog
          key={candidate.id}
          candidate={candidate}
          deleteProject={deleteProject}
          onClose={clear}
          onPendingChange={(value) => { pendingRef.current = value; setPending(value); }}
        />
      ),
  };
}
