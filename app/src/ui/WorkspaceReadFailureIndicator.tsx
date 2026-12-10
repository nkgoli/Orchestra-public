/** Display a workspace read failure with an accessible label and diagnostic tooltip rather than relying on error color alone. */
import type { WorkspaceReadFailure } from "./workspace-read-failure.js";
import "./workspace-read-failure.css";

/** UI-159/160: text and accessible description accompany the error color. */
export function WorkspaceReadFailureIndicator({ failure }: { readonly failure: WorkspaceReadFailure }) {
  return <span className="workspace-read-failure" role="img" aria-label={failure.message}
    title={failure.detail}>!</span>;
}
