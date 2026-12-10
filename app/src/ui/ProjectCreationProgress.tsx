/** Display service-reported creation stages and counts without performing file inspection in the renderer. */

import { PROJECT_CREATION_STAGE_LABELS } from "../core/project-creation-progress.js";
import type { ProjectCreationProgress as CreationProgress } from "../core/project-creation-progress.js";

/** UI-106/120: only reported file counts make the progress bar determinate. */
export function ProjectCreationProgress({ progress }: { readonly progress?: CreationProgress | null }) {
  const counted = progress?.totalFiles !== undefined && progress.totalFiles > 0;
  return <section className="project-creation-progress" aria-label="Project creation progress">
    <strong role="status" aria-live="polite" aria-atomic="true">
      {progress == null ? "Creating project…" : PROJECT_CREATION_STAGE_LABELS[progress.stage]}
    </strong>
    <progress aria-label={progress?.stage === "materializing" ? "Files copied" : progress?.stage === "checking" ? "Files checked" : "Project creation progress"}
      {...(counted ? { value: progress.completedFiles, max: progress.totalFiles } : {})} />
    {progress?.totalFiles !== undefined && <span>
      {progress.completedFiles} of {progress.totalFiles} files {progress.stage === "materializing" ? "copied" : "checked"}
    </span>}
    <small>{progress === null
      ? "Progress updates are temporarily unavailable. Waiting for the creation result…"
      : "Larger repositories can take a few minutes. Keep this window open while setup finishes."}</small>
  </section>;
}
