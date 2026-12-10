/** Confirm deletion of one projected project, serialize submission and report the parent command’s outcome. */

import { useEffect, useId, useRef, useState } from "react";
import type { ProjectSummary } from "../core/project-summary.js";

/** Show deletion consequences with cancel-first focus and retain the confirmation when deletion is refused or fails. */
export function ProjectDeletionDialog({
  candidate,
  deleteProject,
  onClose,
  onPendingChange,
}: {
  readonly candidate: ProjectSummary;
  readonly deleteProject: (project: ProjectSummary) => Promise<boolean>;
  readonly onClose: () => void;
  readonly onPendingChange?: (pending: boolean) => void;
}) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef(false);
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const previousFocus = document.activeElement;
    cancelRef.current?.focus();

    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  /** Invoke deletion once while pending, notify the parent busy state and close only after a confirmed successful result. */
  const confirm = async (): Promise<void> => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    onPendingChange?.(true);
    setStatus("Deleting project…");
    let deleted = false;
    try {
      deleted = await deleteProject(candidate);
      if (!deleted) {
        setStatus(
          "Orchestra could not delete the project. Stop any active agent work, then try again.",
        );
      }
    } catch {
      setStatus("Orchestra could not delete the project. Try again.");
    } finally {
      pendingRef.current = false;
      setPending(false);
      onPendingChange?.(false);
    }
    if (deleted) onClose();
  };

  return (
    <section
      className="factory-recents__delete-confirmation"
      role="group"
      aria-labelledby={titleId}
    >
      <header>
        <h3 id={titleId}>Delete {candidate.name}?</h3>
        <p>This cannot be undone from Orchestra.</p>
      </header>
      <p>
        Local conversations, attachments, outputs, workspaces, and derived
        views for <strong>{candidate.name}</strong> will be removed. Immutable
        audit facts and hashes are retained.
      </p>
      <p>
        Orchestra will close this project's terminal windows and Preview.
        Active agent work must already be finished or stopped.
      </p>
      {status.length > 0 && <p role="status">{status}</p>}
      <footer>
        <button
          ref={cancelRef}
          type="button"
          onClick={() => { if (!pendingRef.current) onClose(); }}
          disabled={pending}
        >
          Cancel
        </button>
        <button
          type="button"
          className="is-danger"
          onClick={() => void confirm()}
          disabled={pending}
        >
          Delete project
        </button>
      </footer>
    </section>
  );
}
