/** Map authorized workspace read failures to fixed UI explanations and diagnostic coordinates; raw exception text is never used as a tooltip. */
import { diagnosticContext } from "../client/service-request-error.js";

/** UI-159/160: fixed, content-free explanations for failed authorized reads. */
export interface WorkspaceReadFailure {
  readonly message: string;
  readonly stale: boolean;
  readonly detail: string;
}

const MESSAGES = new Map([
  ["PROJECT_WORKSPACE_REVISION_UNAVAILABLE", "This revision is no longer available. Refresh project files to load the current revision."],
  ["PROJECT_GIT_REVISION_UNAVAILABLE", "This revision is no longer available. Refresh project files to load the current revision."],
  ["PROJECT_WORKSPACE_TRANSPORT_FAILED", "The connection to the project service failed. Try again when it is available."],
  ["PROJECT_WORKSPACE_UNAVAILABLE", "The project workspace is unavailable or access is no longer authorized."],
  ["PROJECT_WORKSPACE_FILE_UNAVAILABLE", "This file is not available in the selected revision. Refresh project files or choose another file."],
  ["PROJECT_WORKSPACE_FILE_HIDDEN", "This file looks like it contains a credential, so Code does not show it."],
  ["PROJECT_WORKSPACE_RESPONSE_TOO_LARGE", "This file or folder exceeds the supported preview size."],
  ["PROJECT_WORKSPACE_TEXT_UNSUPPORTED", "This file contains binary or unsupported text and cannot be shown in Code."],
  ["PROJECT_WORKSPACE_RESPONSE_INVALID", "The service returned an invalid file or folder response. Refresh project files and try again."],
  ["PROJECT_WORKSPACE_DIRECTORY_INVALID", "The service returned an invalid file or folder response. Refresh project files and try again."],
  ["PROJECT_WORKSPACE_PAGE_INVALID", "The service returned an invalid file or folder response. Refresh project files and try again."],
  ["PROJECT_OUTPUT_TOO_LARGE", "This file is larger than the media preview size in Settings → Limits."],
  ["PROJECT_OUTPUT_MEDIA_UNSUPPORTED", "This file is not a supported image or PDF, or its contents are damaged."],
  ["PROJECT_OUTPUT_CHANGED", "The file changed while opening. Try again when the write finishes."],
]);

/** Recognize unavailable revisions for the refresh affordance and expose only known reason codes plus the bounded request identifier. */
export function workspaceReadFailure(error: unknown, kind: "file" | "folder"): WorkspaceReadFailure {
  const context = diagnosticContext(error);
  const code = context.reasonCode;
  const stale = code === "PROJECT_WORKSPACE_REVISION_UNAVAILABLE" || code === "PROJECT_GIT_REVISION_UNAVAILABLE";
  const knownMessage = code === undefined ? undefined : MESSAGES.get(code);
  const message = knownMessage ?? `This ${kind} could not be loaded. Try again.`;
  // Unknown exception text, response bodies and host locations never enter the tooltip.
  const knownCode = knownMessage === undefined ? undefined : code;
  return { message, stale, detail: [message, knownCode,
    context.requestId === undefined ? undefined : `Request: ${context.requestId}`,
  ].filter(Boolean).join("\n") };
}
