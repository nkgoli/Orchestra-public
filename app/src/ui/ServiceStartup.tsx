/** Present observed local-service startup progress and diagnostic-linked failures with explicit retry controls. */

import { ProjectOpeningShell } from "./ProjectOpeningShell.js";
import type { HumanChatDraftSource } from "./human-chat-draft.js";

type ServiceStartupState =
  | {
      readonly status: "starting";
      readonly message: string;
    }
  | {
      readonly status: "failed";
      readonly reason: string;
      readonly diagnosticId?: string;
    };

export interface ServiceStartupProps {
  readonly state: ServiceStartupState;
  readonly projectName?: string | undefined;
  readonly draftSource?: HumanChatDraftSource | undefined;
  readonly connectionTimedOut?: boolean;
  readonly onRetry: () => void;
  readonly onRevealDiagnostics: () => void;
}

/**
 * Automatic desktop boot surface.
 *
 * Starting the packaged sidecar is an application responsibility, not a setup task for
 * the user. This view reports observed progress until authenticated bootstrap succeeds.
 */
export function ServiceStartup({
  state,
  projectName,
  draftSource,
  connectionTimedOut = false,
  onRetry,
  onRevealDiagnostics,
}: ServiceStartupProps) {
  return (
    <ProjectOpeningShell projectName={projectName} draftSource={draftSource}>
        {state.status === "starting" ? (
          <div
            className="service-startup__progress"
            role={connectionTimedOut ? "alert" : "status"}
            aria-live="polite"
          >
            <span className="service-startup__spinner" aria-hidden="true" />
            <p>{connectionTimedOut ? "Connecting is taking longer than usual" : "Connecting in the background…"}
              <span>{connectionTimedOut ? "We’ll keep trying automatically." : state.message}</span></p>
            {connectionTimedOut && <button type="button" onClick={onRetry}>Retry connection</button>}
          </div>
        ) : (
          <>
            <h1>Orchestra needs attention</h1>
            <p className="service-startup__reason" role="alert">
              {state.reason}
            </p>
            <div className="service-startup__actions">
              <button type="button" onClick={onRetry}>
                Try startup again
              </button>
              {state.diagnosticId !== undefined && (
                <button type="button" onClick={onRevealDiagnostics}>
                  Open diagnostics
                </button>
              )}
            </div>
            {state.diagnosticId !== undefined && (
              <p className="service-startup__diagnostic">
                Diagnostic ID: <code>{state.diagnosticId}</code>
              </p>
            )}
          </>
        )}
    </ProjectOpeningShell>
  );
}
